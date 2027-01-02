import type { Hono } from "hono";
import * as v from "valibot";
import {
  attemptExpandPlanRequestSchema,
  attemptHeartbeatRequestSchema,
  claimAttemptRequestSchema,
  readBoundedJsonBody,
  type TrustTier,
} from "@unici/shared";
import type { BinaryCache, CacheWriteCredentials } from "../../caches/binary-cache.ts";
import { verifyClaimToken } from "../../crypto/hmac.ts";
import type { SqlDatabase } from "../../db/database.ts";
import {
  escalateResourceLedger,
  getBuildById,
  listBuildsForEvaluation,
  listEvalBindings,
  recordAttemptHeartbeat,
  setEvaluationFlakeLock,
  upsertBuildPlan,
} from "../../db/repository.ts";
import { computeResourceRequirements } from "../../scheduler/router.ts";
import {
  LogQuotaExceededError,
  defaultHeartbeatIntervalSec,
  findAttemptById,
  getEvaluationById,
  isMainBranchRef,
  maxAttemptClaimBodyBytes,
  maxAttemptHeartbeatBodyBytes,
  maxPlanBodyBytes,
  type AttemptLookupRow,
  type GithubIngestDeps,
  type ProjectSlugRow,
} from "./auth.ts";
import { emitLogChunks, lookupLightBuildStep } from "./log-attribution.ts";

function parseRepoOwnerAndName(repoFullName: string | null | undefined): {
  owner: string | null;
  repo: string | null;
} {
  if (!repoFullName) {
    return { owner: null, repo: null };
  }
  const parts = repoFullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { owner: null, repo: null };
  }
  return { owner: parts[0], repo: parts[1] };
}

async function resolveCacheAccess(params: {
  caches: readonly BinaryCache[];
  trustTier: TrustTier;
  isMainRef: boolean;
  repoFullName: string | null;
  prNumber: number | null;
  gitRef: string | null;
}): Promise<{
  substituters: string[];
  extraTrustedPublicKeys: string[];
  writeCredentials: CacheWriteCredentials[];
}> {
  const { owner, repo } = parseRepoOwnerAndName(params.repoFullName);
  const ctx = {
    trustTier: params.trustTier,
    isMainRef: params.isMainRef,
    owner,
    repo,
    prNumber: params.prNumber,
    gitRef: params.gitRef,
  };
  const sorted = params.caches.toSorted((a, b) => a.priority - b.priority);
  const substituters: string[] = [];
  const extraTrustedPublicKeys: string[] = [];
  const writeCredentials: CacheWriteCredentials[] = [];
  for (const cache of sorted) {
    const readUrls = cache.resolveReadUrls(ctx);
    for (const url of readUrls) {
      if (!substituters.includes(url)) {
        substituters.push(url);
      }
    }
    if (
      readUrls.length > 0 &&
      cache.publicKey &&
      !extraTrustedPublicKeys.includes(cache.publicKey)
    ) {
      extraTrustedPublicKeys.push(cache.publicKey);
    }
    const creds = await cache.issueWriteCredentials(ctx);
    if (creds !== null) {
      writeCredentials.push(creds);
    }
  }
  return { substituters, extraTrustedPublicKeys, writeCredentials };
}

export async function upsertBuildOutputsBatch(
  db: SqlDatabase,
  buildId: string,
  outputs: readonly {
    name: string;
    outPath: string;
    narHash?: string | null;
    narSize?: number | null;
  }[],
): Promise<void> {
  await db.batch(
    outputs.map((output) => ({
      sql: `INSERT INTO build_outputs (id, build_id, name, out_path, nar_hash, nar_size)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(build_id, name) DO UPDATE SET
              out_path = excluded.out_path,
              nar_hash = COALESCE(excluded.nar_hash, build_outputs.nar_hash),
              nar_size = COALESCE(excluded.nar_size, build_outputs.nar_size)`,
      params: [
        crypto.randomUUID(),
        buildId,
        output.name,
        output.outPath,
        output.narHash ?? null,
        output.narSize ?? null,
      ],
    })),
  );
}

export async function verifyAttemptRequest<T extends { token: string }>(
  deps: GithubIngestDeps,
  request: Request,
  maxBytes: number,
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  invalidLabel: string,
): Promise<
  | { ok: true; data: T; attemptRow: AttemptLookupRow }
  | { ok: false; status: 400 | 401 | 404 | 413 | 503; error: string }
> {
  const claimSecret = deps.config.claimSecret;
  if (!claimSecret) {
    return { ok: false, status: 503, error: "claim token secret not configured" };
  }
  const bodyResult = await readBoundedJsonBody(request, maxBytes);
  if (!bodyResult.ok) {
    return { ok: false, status: bodyResult.status, error: bodyResult.error };
  }
  const parsed = v.safeParse(schema, bodyResult.value);
  if (!parsed.success) {
    return { ok: false, status: 400, error: parsed.issues[0]?.message ?? invalidLabel };
  }
  const verified = await verifyClaimToken({ token: parsed.output.token, secret: claimSecret });
  if (!verified.valid) {
    return { ok: false, status: 401, error: `invalid claim token: ${verified.reason}` };
  }
  const attemptRow = await findAttemptById(deps.db, verified.payload.attemptId);
  if (!attemptRow) {
    return { ok: false, status: 404, error: "attempt not found" };
  }
  return { ok: true, data: parsed.output, attemptRow };
}

export function registerAttemptLifecycleRoutes(app: Hono, deps: GithubIngestDeps): void {
  app.post("/api/v1/attempts/claim", async (c) => {
    const verified = await verifyAttemptRequest(
      deps,
      c.req.raw,
      maxAttemptClaimBodyBytes,
      claimAttemptRequestSchema,
      "invalid claim payload",
    );
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status);
    }
    const { data, attemptRow } = verified;
    if (attemptRow.status !== "dispatched") {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (!build) {
      return c.json({ error: "build not found" }, 404);
    }
    if (build.currentAttemptId !== attemptRow.id) {
      return c.json({ error: "attempt is no longer active for this build" }, 409);
    }
    if (build.status !== "queued" && build.status !== "running") {
      return c.json({ error: `build is already ${build.status}` }, 409);
    }
    const evaluation = await getEvaluationById(deps.db, build.evaluationId);
    if (!evaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const project = await deps.db.first<ProjectSlugRow>(
      "SELECT id, slug, repo_url, default_branch, enabled FROM projects WHERE id = ?",
      [build.projectId],
    );
    if (!project) {
      return c.json({ error: "project not found" }, 404);
    }

    const now = Date.now();
    // Transition dispatched -> running atomically and require active build so replayed or cancelled attempts cannot receive writeCredentials
    const batchResults = await deps.db.batch([
      {
        sql: `UPDATE attempts
              SET status = 'running',
                  last_heartbeat_at = ?,
                  runner_name = COALESCE(?, runner_name),
                  provider_id = COALESCE(?, provider_id),
                  external_run_id = COALESCE(?, external_run_id)
              WHERE id = ? AND status = 'dispatched'`,
        params: [
          now,
          data.runnerName ?? null,
          data.providerId ?? null,
          data.externalRunId ?? null,
          attemptRow.id,
        ],
      },
      {
        sql: `UPDATE builds
              SET status = 'running', current_attempt_id = ?, updated_at = ?
              WHERE id = ? AND current_attempt_id = ? AND status IN ('queued', 'running')`,
        params: [attemptRow.id, now, build.id, attemptRow.id],
      },
    ]);
    if ((batchResults[0]?.changes ?? 0) === 0 || (batchResults[1]?.changes ?? 0) === 0) {
      return c.json({ error: "attempt is already claimed or build is no longer active" }, 409);
    }

    const requirements = await computeResourceRequirements(deps.db, {
      projectId: build.projectId,
      attrPath: build.attrPath,
      system: build.system,
    });
    const bindings = await listEvalBindings(deps.db, evaluation.id);
    let prNumber: number | null = null;
    let repoFullName: string | null = null;
    for (const binding of bindings) {
      if (binding.platform !== "github") {
        continue;
      }
      if (prNumber === null && binding.prNumber !== null) {
        prNumber = binding.prNumber;
      }
      if (repoFullName === null && binding.repoFullName !== null) {
        repoFullName = binding.repoFullName;
      }
    }
    const isMainRef =
      evaluation.trustTier === "trusted_only" &&
      build.trustTier === "trusted_only" &&
      prNumber === null &&
      isMainBranchRef(evaluation.gitRef, project.default_branch);
    const cacheAccess = await resolveCacheAccess({
      caches: deps.caches ?? [],
      trustTier: build.trustTier,
      isMainRef,
      repoFullName,
      prNumber,
      gitRef: evaluation.gitRef,
    });

    return c.json({
      attemptId: attemptRow.id,
      buildId: build.id,
      evaluationId: evaluation.id,
      projectSlug: project.slug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      trustTier: build.trustTier,
      memoryMbHint: requirements.requiredMemoryMb,
      diskGbHint: requirements.requiredDiskGb,
      timeoutSecHint: requirements.requiredTimeoutSec,
      substituters: cacheAccess.substituters,
      ...(cacheAccess.extraTrustedPublicKeys.length > 0
        ? { extraTrustedPublicKeys: cacheAccess.extraTrustedPublicKeys }
        : {}),
      heartbeatIntervalSec: deps.heartbeatIntervalSec ?? defaultHeartbeatIntervalSec,
      ...(cacheAccess.writeCredentials.length > 0
        ? { writeCredentials: cacheAccess.writeCredentials }
        : {}),
      commitSha: evaluation.commitSha,
      gitRef: evaluation.gitRef,
      flakeRef: evaluation.flakeRef,
      repoUrl: project.repo_url,
    });
  });

  app.post("/api/v1/attempts/expand-plan", async (c) => {
    const verified = await verifyAttemptRequest(
      deps,
      c.req.raw,
      maxPlanBodyBytes,
      attemptExpandPlanRequestSchema,
      "invalid expand-plan payload",
    );
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status);
    }
    const { data: body, attemptRow } = verified;
    if (attemptRow.status !== "running") {
      return c.json({ error: `attempt is not running (${attemptRow.status})` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (!build) {
      return c.json({ error: "build not found" }, 404);
    }
    if (build.currentAttemptId !== attemptRow.id || build.status !== "running") {
      return c.json({ error: "attempt is no longer active for this build" }, 409);
    }
    const evaluation = await getEvaluationById(deps.db, build.evaluationId);
    if (!evaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    if (typeof body.flakeLock === "string" && body.flakeLock.length > 0 && !evaluation.flakeLock) {
      await setEvaluationFlakeLock(deps.db, evaluation.id, body.flakeLock);
    }

    const expandedBuilds =
      body.builds.length > 0
        ? await upsertBuildPlan(deps.db, {
            evaluationId: evaluation.id,
            projectId: build.projectId,
            jobsetId: build.jobsetId,
            trustTier: evaluation.trustTier,
            builds: body.builds,
          })
        : await listBuildsForEvaluation(deps.db, evaluation.id);

    let activeBuildId = build.id;
    const isSyntheticPlaceholder = build.drvPath.startsWith("fallback:gha:");
    const submittedDrvPaths = new Set(body.builds.map((entry) => entry.drvPath));
    const realBuilds = expandedBuilds.filter(
      (entry) =>
        submittedDrvPaths.has(entry.drvPath) &&
        !entry.drvPath.startsWith("fallback:gha:") &&
        entry.drvPath !== build.drvPath,
    );
    if (isSyntheticPlaceholder && realBuilds.length > 0) {
      const targetBuild =
        realBuilds.find(
          (entry) =>
            !entry.isCached && entry.status !== "cached" && entry.currentAttemptId === null,
        ) ?? realBuilds.find((entry) => entry.currentAttemptId === null);
      if (!targetBuild) {
        return c.json({ error: "no unclaimed build available in expanded plan" }, 409);
      }
      activeBuildId = targetBuild.id;
      const now = Date.now();
      const [placeholderAttempts, targetMaxRow] = await Promise.all([
        deps.db.all<{ id: string; attempt_no: number }>(
          "SELECT id, attempt_no FROM attempts WHERE build_id = ? ORDER BY attempt_no DESC",
          [build.id],
        ),
        deps.db.first<{ max_no: number }>(
          "SELECT COALESCE(MAX(attempt_no), 0) AS max_no FROM attempts WHERE build_id = ?",
          [targetBuild.id],
        ),
      ]);
      const attemptOffset = Number(targetMaxRow?.max_no ?? 0);
      const batchStatements: Array<{ sql: string; params: unknown[] }> = [];
      // Shift attempt_no descending before re-pointing so UNIQUE(build_id, attempt_no) never collides
      if (attemptOffset > 0) {
        for (const row of placeholderAttempts) {
          batchStatements.push({
            sql: "UPDATE attempts SET attempt_no = ? WHERE id = ? AND build_id = ?",
            params: [row.attempt_no + attemptOffset, row.id, build.id],
          });
        }
      }
      // Re-point all attempts, log_chunks, and pending GitHub check runs before deleting the placeholder
      batchStatements.push(
        {
          sql: "UPDATE attempts SET build_id = ? WHERE build_id = ?",
          params: [targetBuild.id, build.id],
        },
        {
          sql: "UPDATE log_chunks SET build_id = ? WHERE build_id = ?",
          params: [targetBuild.id, build.id],
        },
        {
          sql: `UPDATE builds
                SET current_attempt_id = ?,
                    status = CASE WHEN status IN ('blocked', 'queued') THEN 'running' ELSE status END,
                    updated_at = ?
                WHERE id = ? AND (current_attempt_id IS NULL OR current_attempt_id = ?)`,
          params: [attemptRow.id, now, targetBuild.id, attemptRow.id],
        },
        {
          sql: `UPDATE OR IGNORE github_check_runs
                SET external_id = ?, updated_at = ?
                WHERE evaluation_id = ? AND external_id = ?`,
          params: [targetBuild.id, now, evaluation.id, build.id],
        },
        {
          sql: "DELETE FROM github_check_runs WHERE evaluation_id = ? AND external_id = ?",
          params: [evaluation.id, build.id],
        },
        {
          sql: `DELETE FROM builds
                WHERE id = ?
                  AND status = 'running'
                  AND current_attempt_id = ?
                  AND NOT EXISTS (SELECT 1 FROM attempts WHERE build_id = builds.id)
                  AND NOT EXISTS (SELECT 1 FROM log_chunks WHERE build_id = builds.id)`,
          params: [build.id, attemptRow.id],
        },
      );
      await deps.db.batch(batchStatements as never);
    }

    const builds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const refreshedEval = (await getEvaluationById(deps.db, evaluation.id)) ?? evaluation;
    await deps.onEvaluationUpdated?.({ evaluation: refreshedEval, builds });
    return c.json({
      ok: true,
      evaluationId: refreshedEval.id,
      activeBuildId,
      builds,
    });
  });

  app.post("/api/v1/attempts/heartbeat", async (c) => {
    const verified = await verifyAttemptRequest(
      deps,
      c.req.raw,
      maxAttemptHeartbeatBodyBytes,
      attemptHeartbeatRequestSchema,
      "invalid heartbeat payload",
    );
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status);
    }
    const { data: body, attemptRow } = verified;
    const timestamp = body.timestamp ?? Date.now();
    const updated = await recordAttemptHeartbeat(deps.db, {
      attemptId: attemptRow.id,
      timestamp,
    });
    if (!updated) {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (build && body.logChunk && body.logChunk.length > 0) {
      try {
        const targetStep = await lookupLightBuildStep(
          deps.db,
          build.evaluationId,
          build.id,
          attemptRow.attempt_no,
        );
        await emitLogChunks({
          deps,
          buildId: build.id,
          evaluationId: build.evaluationId,
          attemptId: attemptRow.id,
          stream: body.stream,
          chunk: body.logChunk,
          timestamp,
          workflow: targetStep?.workflow,
          step: targetStep?.step,
        });
      } catch (error) {
        if (error instanceof LogQuotaExceededError) {
          return c.json({ error: error.message }, 413);
        }
        throw error;
      }
    }
    if (
      build &&
      build.trustTier === "trusted_only" &&
      (body.memoryMbUsed !== undefined || body.diskGbUsed !== undefined)
    ) {
      const safeMemory =
        body.memoryMbUsed !== undefined &&
        Number.isFinite(body.memoryMbUsed) &&
        body.memoryMbUsed > 0
          ? Math.min(body.memoryMbUsed, 131_072)
          : undefined;
      const safeDisk =
        body.diskGbUsed !== undefined && Number.isFinite(body.diskGbUsed) && body.diskGbUsed > 0
          ? Math.min(body.diskGbUsed, 2048)
          : undefined;
      if (safeMemory !== undefined || safeDisk !== undefined) {
        // Only trusted builds may raise shared project resource_ledger watermarks
        await escalateResourceLedger(deps.db, {
          projectId: build.projectId,
          attrPath: build.attrPath,
          system: build.system,
          minMemoryMb: safeMemory,
          minDiskGb: safeDisk,
          incrementEscalation: false,
        });
      }
    }
    return c.json({ ok: true, attemptId: attemptRow.id, timestamp });
  });
}
