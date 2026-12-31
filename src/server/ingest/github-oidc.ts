import { Hono } from "hono";
import * as v from "valibot";
import { classifyNixFailure } from "../../shared/nix-log.ts";
import {
  attemptCompleteRequestSchema,
  attemptHeartbeatRequestSchema,
  claimAttemptRequestSchema,
  failureKindSchema,
  ingestCompleteRequestSchema,
  ingestEventsRequestSchema,
  ingestPlanRequestSchema,
  terminalBuildStatuses,
  type Build,
  type BuildStatus,
  type Evaluation,
  type FailureKind,
  type Project,
  type SpindleLogFrame,
  type TrustTier,
} from "../../shared/protocol.ts";
import type { BinaryCache, CacheWriteCredentials } from "../caches/binary-cache.ts";
import type { LoadedConfig } from "../config/config.ts";
import { verifyClaimToken } from "../crypto/hmac.ts";
import { verifyRs256Jwt, type JwtClaims } from "../crypto/jwt.ts";
import type { SqlDatabase } from "../db/database.ts";
import {
  addEvalBinding,
  appendLogChunksBatch,
  completeAttempt,
  escalateResourceLedger,
  getBuildById,
  getBuildLogBytes,
  getEvaluationLogBytes,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  listEvalBindings,
  onBuildTerminal,
  recordAttemptHeartbeat,
  upsertBuildPlan,
  upsertJobset,
} from "../db/repository.ts";
import { readBoundedJsonBody } from "../http/body.ts";
import { resolveGitHubProject } from "./github-projects.ts";
import type { ComputeProvider } from "../providers/provider.ts";
import {
  computeResourceRequirements,
  dispatchFallback,
  escalateFailureResources,
  retryableFailureKinds,
} from "../scheduler/router.ts";

const maxLogChunkBytes = 64 * 1024;
const maxBuildLogBytes = 8 * 1024 * 1024;
const maxEvaluationLogBytes = 32 * 1024 * 1024;
const maxPlanBodyBytes = 4 * 1024 * 1024;
const maxEventsBodyBytes = 2 * 1024 * 1024;
const maxCompleteBodyBytes = 512 * 1024;
const maxAttemptClaimBodyBytes = 64 * 1024;
const maxAttemptHeartbeatBodyBytes = 512 * 1024;
const maxAttemptCompleteBodyBytes = 2 * 1024 * 1024;
const defaultHeartbeatIntervalSec = 30;
const defaultMaxAttempts = 3;
const terminalStatusSet = new Set<BuildStatus>(terminalBuildStatuses);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

class LogQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogQuotaExceededError";
  }
}

const extendedIngestCompleteSchema = v.object({
  ...ingestCompleteRequestSchema.entries,
  buildId: v.optional(v.string()),
  attemptId: v.optional(v.string()),
  failureKind: v.optional(v.nullable(failureKindSchema)),
  failureMessage: v.optional(v.nullable(v.string())),
  exitCode: v.optional(v.nullable(v.number())),
  logTail: v.optional(v.string()),
});

const extendedAttemptCompleteSchema = v.object({
  ...attemptCompleteRequestSchema.entries,
  memoryMbUsed: v.optional(v.number()),
  diskGbUsed: v.optional(v.number()),
  durationSec: v.optional(v.number()),
});

export interface GithubIngestDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  caches?: readonly BinaryCache[];
  providers?: readonly ComputeProvider[];
  oidcJwksUrl?: string;
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  heartbeatIntervalSec?: number;
  onLogFrame?: (evaluationId: string, frame: SpindleLogFrame) => void | Promise<void>;
  onLogFrames?: (evaluationId: string, frames: readonly SpindleLogFrame[]) => void | Promise<void>;
  onBuildTerminal?: (params: {
    buildId: string;
    status: BuildStatus;
    unblockedBuildIds: string[];
    dependencyFailedBuildIds: string[];
  }) => void | Promise<void>;
  onEvaluationUpdated?: (params: {
    evaluation: Evaluation;
    builds: Build[];
    changedBuildIds?: readonly string[];
  }) => void | Promise<void>;
  dispatchFallbackFn?: typeof dispatchFallback;
}

interface OidcBinding {
  repositoryId: string;
  runId: string;
  runAttempt: string;
  sha: string;
  ref: string;
}

interface EvaluationRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  status: Evaluation["status"];
  trust_tier: TrustTier;
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
  oidc_repository_id: string | null;
  oidc_run_id: string | null;
  oidc_run_attempt: string | null;
  oidc_sha: string | null;
  oidc_ref: string | null;
}

interface EvaluationWithOidc {
  evaluation: Evaluation;
  oidcBinding: OidcBinding | null;
}

interface AttemptLookupRow {
  id: string;
  build_id: string;
  attempt_no: number;
  provider_id: string | null;
  runner_name: string | null;
  external_run_id: string | null;
  status: string;
}

interface ProjectSlugRow {
  id: string;
  slug: string;
  repo_url: string;
  default_branch: string;
  enabled: number;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return [text];
  }
  const chunks: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    let end = Math.min(offset + maxBytes, bytes.byteLength);
    // Avoid splitting multi-byte UTF-8 continuation bytes (0b10xxxxxx)
    while (end > offset && end < bytes.byteLength && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end === offset) {
      end = Math.min(offset + maxBytes, bytes.byteLength);
    }
    chunks.push(textDecoder.decode(bytes.subarray(offset, end)));
    offset = end;
  }
  return chunks;
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) {
    return null;
  }
  const prefix = "bearer ";
  if (headerValue.length <= prefix.length) {
    return null;
  }
  if (headerValue.slice(0, prefix.length).toLowerCase() !== prefix) {
    return null;
  }
  const token = headerValue.slice(prefix.length).trim();
  return token.length > 0 ? token : null;
}

function stringClaim(claims: JwtClaims, key: string): string | null {
  const value = (claims as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isMainBranchRef(gitRef: string | null | undefined, defaultBranch: string): boolean {
  if (!gitRef) {
    return false;
  }
  return gitRef === defaultBranch || gitRef === `refs/heads/${defaultBranch}`;
}

function deriveOidcTrustTier(params: {
  claims: JwtClaims;
  defaultBranch: string;
  requested: TrustTier;
}): TrustTier {
  if (params.requested === "ephemeral_sandboxed") {
    return "ephemeral_sandboxed";
  }
  const eventName = stringClaim(params.claims, "event_name");
  const ref = stringClaim(params.claims, "ref");
  const refProtected = stringClaim(params.claims, "ref_protected");
  // Pull request OIDC tokens (including pull_request_target) may execute untrusted PR code, so clamp them to sandboxed
  if (
    eventName === "pull_request" ||
    eventName === "pull_request_target" ||
    (ref !== null && ref.startsWith("refs/pull/"))
  ) {
    return "ephemeral_sandboxed";
  }
  if (refProtected === "true" || isMainBranchRef(ref, params.defaultBranch)) {
    return "trusted_only";
  }
  return "ephemeral_sandboxed";
}

function mapEvaluationRow(row: EvaluationRow): Evaluation {
  return {
    id: row.id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    commitSha: row.commit_sha,
    runSeq: row.run_seq,
    gitRef: row.git_ref,
    flakeRef: row.flake_ref,
    status: row.status,
    trustTier: row.trust_tier,
    evalError: row.eval_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function mapOidcBindingRow(row: EvaluationRow): OidcBinding | null {
  if (
    row.oidc_repository_id === null &&
    row.oidc_run_id === null &&
    row.oidc_run_attempt === null &&
    row.oidc_sha === null &&
    row.oidc_ref === null
  ) {
    return null;
  }
  return {
    repositoryId: row.oidc_repository_id ?? "",
    runId: row.oidc_run_id ?? "",
    runAttempt: row.oidc_run_attempt ?? "",
    sha: row.oidc_sha ?? "",
    ref: row.oidc_ref ?? "",
  };
}

function oidcBindingMatches(stored: OidcBinding | null, caller: OidcBinding): boolean {
  if (!stored) {
    return false;
  }
  return (
    stored.repositoryId === caller.repositoryId &&
    stored.runId === caller.runId &&
    stored.runAttempt === caller.runAttempt &&
    stored.sha === caller.sha &&
    stored.ref === caller.ref
  );
}

async function getEvaluationWithOidc(
  db: SqlDatabase,
  evaluationId: string,
): Promise<EvaluationWithOidc | null> {
  const row = await db.first<EvaluationRow>("SELECT * FROM evaluations WHERE id = ?", [
    evaluationId,
  ]);
  return row ? { evaluation: mapEvaluationRow(row), oidcBinding: mapOidcBindingRow(row) } : null;
}

async function getEvaluationById(
  db: SqlDatabase,
  evaluationId: string,
): Promise<Evaluation | null> {
  const found = await getEvaluationWithOidc(db, evaluationId);
  return found ? found.evaluation : null;
}

async function authorizeGithubOidc(
  deps: GithubIngestDeps,
  authHeader: string | undefined,
): Promise<
  | { ok: true; claims: JwtClaims; repo: string; oidcBinding: OidcBinding; project: Project }
  | { ok: false; status: 401 | 403; error: string }
> {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return { ok: false, status: 401, error: "missing bearer OIDC token" };
  }
  const jwksUrl = deps.oidcJwksUrl ?? `${deps.config.oidcIssuer}/.well-known/jwks`;
  let claims: JwtClaims;
  try {
    claims = await verifyRs256Jwt({
      token,
      jwksUrl,
      expectedIssuer: deps.config.oidcIssuer,
      expectedAudience: deps.config.publicBaseUrl,
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    return {
      ok: false,
      status: 401,
      error: error instanceof Error ? error.message : "invalid OIDC token",
    };
  }
  const repo = stringClaim(claims, "repository");
  const repositoryId = stringClaim(claims, "repository_id");
  const runId = stringClaim(claims, "run_id");
  const runAttempt = stringClaim(claims, "run_attempt");
  const sha = stringClaim(claims, "sha");
  const ref = stringClaim(claims, "ref");
  if (!repo || !repositoryId || !runId || !runAttempt || !sha || !ref) {
    return {
      ok: false,
      status: 403,
      error: "OIDC token missing required repository/run binding claims",
    };
  }
  const visibility =
    stringClaim(claims, "repository_visibility") === "public" ? "public" : "private";
  const resolved = await resolveGitHubProject({
    db: deps.db,
    repoFullName: repo,
    allowedOwners: deps.config.allowedOwners,
    visibility,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      status: 403,
      error:
        resolved.reason === "disabled"
          ? `repository ${repo} is disabled`
          : `repository ${repo} is not allowlisted`,
    };
  }
  return {
    ok: true,
    claims,
    repo,
    oidcBinding: { repositoryId, runId, runAttempt, sha, ref },
    project: resolved.project,
  };
}

async function resolveValidAttemptId(
  db: SqlDatabase,
  attemptId: string | undefined,
  buildId: string,
): Promise<string | null> {
  if (!attemptId) {
    return null;
  }
  const attemptRow = await db.first<AttemptLookupRow>(
    "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ? AND build_id = ?",
    [attemptId, buildId],
  );
  return attemptRow ? attemptRow.id : null;
}

async function emitLogChunks(params: {
  deps: GithubIngestDeps;
  buildId: string;
  evaluationId: string;
  attemptId?: string | null;
  stream: "stdout" | "stderr" | "system";
  chunk: string;
  timestamp: number;
}): Promise<number> {
  const totalBytes = textEncoder.encode(params.chunk).byteLength;
  const [buildBytes, evalBytes] = await Promise.all([
    getBuildLogBytes(params.deps.db, params.buildId),
    getEvaluationLogBytes(params.deps.db, params.evaluationId),
  ]);
  if (buildBytes + totalBytes > maxBuildLogBytes) {
    throw new LogQuotaExceededError(`build log quota exceeded (${maxBuildLogBytes} bytes)`);
  }
  if (evalBytes + totalBytes > maxEvaluationLogBytes) {
    throw new LogQuotaExceededError(
      `evaluation log quota exceeded (${maxEvaluationLogBytes} bytes)`,
    );
  }
  const slices = splitUtf8Chunks(params.chunk, maxLogChunkBytes);
  const chunkIds = await appendLogChunksBatch(
    params.deps.db,
    slices.map((slice) => ({
      buildId: params.buildId,
      attemptId: params.attemptId ?? null,
      stream: params.stream,
      payload: slice,
    })),
  );
  const frames: SpindleLogFrame[] = slices.map((slice, index) => ({
    type: "data",
    cursor: chunkIds[index] ?? 0,
    stream: params.stream,
    chunk: slice,
    timestamp: params.timestamp,
  }));
  if (params.deps.onLogFrames) {
    await params.deps.onLogFrames(params.evaluationId, frames);
  } else if (params.deps.onLogFrame) {
    for (const frame of frames) {
      await params.deps.onLogFrame(params.evaluationId, frame);
    }
  }
  return chunkIds[chunkIds.length - 1] ?? 0;
}

function deriveEvaluationStatusFromBuilds(builds: readonly Build[]): Evaluation["status"] {
  if (builds.length === 0) {
    return "succeeded";
  }
  if (
    builds.some((b) => b.status === "running" || b.status === "queued" || b.status === "blocked")
  ) {
    return "running";
  }
  if (
    builds.some(
      (b) =>
        b.status === "failed_build" ||
        b.status === "dependency_failed" ||
        b.status === "aborted_infra",
    )
  ) {
    return "failed";
  }
  if (builds.some((b) => b.status === "cancelled")) {
    return "cancelled";
  }
  return "succeeded";
}

async function reconcileEvaluationStatusFromBuilds(params: {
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

async function finalizeBuildOrFallback(params: {
  deps: GithubIngestDeps;
  build: Build;
  evaluation: Evaluation;
  projectSlug: string;
  failureKind: FailureKind;
  observedMemoryMb?: number | null;
  observedDiskGb?: number | null;
  observedDurationSec?: number | null;
  finishedAt: number;
}): Promise<{
  buildStatus: BuildStatus;
  dispatchedFallback: boolean;
  fallbackAttemptId: string | null;
  fallbackProviderId: string | null;
  unblockedBuildIds: string[];
  dependencyFailedBuildIds: string[];
}> {
  const { deps, build, evaluation, failureKind } = params;
  // Never retry derivation build errors
  if (failureKind === "drv_failed" || !retryableFailureKinds.has(failureKind)) {
    const dag = await onBuildTerminal(deps.db, {
      buildId: build.id,
      status: "failed_build",
      finishedAt: params.finishedAt,
    });
    await deps.onBuildTerminal?.({
      buildId: build.id,
      status: "failed_build",
      ...dag,
    });
    return {
      buildStatus: "failed_build",
      dispatchedFallback: false,
      fallbackAttemptId: null,
      fallbackProviderId: null,
      ...dag,
    };
  }

  const attempts = await listAttemptsForBuild(deps.db, build.id);
  // Exclude only pre-dispatch failures that were never accepted or started by a provider
  const executedAttempts = attempts.filter(
    (attempt) =>
      !(
        attempt.failureKind === "dispatch_error" &&
        attempt.externalRunId === null &&
        attempt.lastHeartbeatAt === null
      ),
  );
  const failedProviderIds = [
    ...new Set(
      executedAttempts
        .filter((attempt) => attempt.status === "infra_error" || attempt.status === "build_error")
        .map((attempt) => attempt.providerId)
        .filter((providerId): providerId is string => providerId !== null),
    ),
  ];
  const maxAttempts = deps.maxAttempts ?? defaultMaxAttempts;
  const remainingAttempts = maxAttempts - executedAttempts.length;
  const providers = deps.providers ?? [];
  const claimSecret = deps.config.claimSecret;

  if (build.trustTier === "trusted_only") {
    await escalateFailureResources(deps.db, {
      projectId: build.projectId,
      attrPath: build.attrPath,
      system: build.system,
      failureKind,
      observedMemoryMb: params.observedMemoryMb,
      observedDiskGb: params.observedDiskGb,
      observedDurationSec: params.observedDurationSec,
    });
  }

  if (remainingAttempts > 0 && providers.length > 0 && claimSecret) {
    const dispatcher = deps.dispatchFallbackFn ?? dispatchFallback;
    const result = await dispatcher({
      db: deps.db,
      providers,
      claimSecret,
      serverUrl: deps.config.publicBaseUrl,
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: build.projectId,
      projectSlug: params.projectSlug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      gitRef: evaluation.gitRef,
      commitSha: evaluation.commitSha,
      trustTier: build.trustTier,
      maxDispatchAttempts: remainingAttempts,
      failedProviderIds,
    });
    if (result.dispatched) {
      return {
        buildStatus: "running",
        dispatchedFallback: true,
        fallbackAttemptId: result.attempt.id,
        fallbackProviderId: result.providerId,
        unblockedBuildIds: [],
        dependencyFailedBuildIds: [],
      };
    }
  }

  const dag = await onBuildTerminal(deps.db, {
    buildId: build.id,
    status: "aborted_infra",
    finishedAt: params.finishedAt,
  });
  await deps.onBuildTerminal?.({
    buildId: build.id,
    status: "aborted_infra",
    ...dag,
  });
  return {
    buildStatus: "aborted_infra",
    dispatchedFallback: false,
    fallbackAttemptId: null,
    fallbackProviderId: null,
    ...dag,
  };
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
    const row = await db.first<EvaluationRow>(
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
    return row ? mapEvaluationRow(row) : null;
  };

  if (!retry) {
    const bound = await findBoundEvaluation();
    if (bound) {
      return { evaluation: bound, created: false };
    }
    const unbound = await db.first<EvaluationRow>(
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
         status, trust_tier, started_at, created_at,
         oidc_repository_id, oidc_run_id, oidc_run_attempt, oidc_sha, oidc_ref
       )
       SELECT
         ?, ?, ?, ?,
         COALESCE((SELECT MAX(run_seq) FROM evaluations WHERE project_id = ? AND commit_sha = ?), 0) + 1,
         ?, ?, 'pending', ?, ?, ?,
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

export function createGithubIngestRoutes(deps: GithubIngestDeps): Hono {
  const app = new Hono();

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

  app.post("/api/v1/ingest/events", async (c) => {
    const auth = await authorizeGithubOidc(deps, c.req.header("authorization"));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxEventsBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(ingestEventsRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid events payload" }, 400);
    }
    const foundEvaluation = await getEvaluationWithOidc(deps.db, parsed.output.evaluationId);
    if (!foundEvaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const { evaluation, oidcBinding } = foundEvaluation;
    if (evaluation.projectId !== auth.project.id) {
      return c.json({ error: "evaluation does not belong to authenticated repository" }, 403);
    }
    if (!oidcBindingMatches(oidcBinding, auth.oidcBinding)) {
      return c.json({ error: "evaluation is not bound to authenticated OIDC workflow run" }, 403);
    }

    const existingBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const buildById = new Map(existingBuilds.map((b) => [b.id, b]));
    const buildByDrv = new Map(existingBuilds.map((b) => [b.drvPath, b]));
    let appendedChunks = 0;
    let updatedBuilds = 0;
    let evalEventsRecorded = 0;
    const unblockedBuildIds = new Set<string>();
    const dependencyFailedBuildIds = new Set<string>();

    try {
      for (const event of parsed.output.events) {
        const timestamp = event.timestamp ?? Date.now();
        const targetBuild = event.buildId
          ? buildById.get(event.buildId)
          : event.drvPath
            ? buildByDrv.get(event.drvPath)
            : undefined;
        if (!targetBuild) {
          if (event.failureKind || event.failureMessage) {
            await deps.db.run(
              "UPDATE evaluations SET eval_error = COALESCE(?, eval_error) WHERE id = ?",
              [event.failureMessage ?? event.failureKind ?? null, evaluation.id],
            );
            evalEventsRecorded += 1;
          }
          if (event.chunk && event.chunk.length > 0) {
            const singleBuild = existingBuilds.length === 1 ? existingBuilds[0] : undefined;
            if (singleBuild) {
              const validAttemptId = await resolveValidAttemptId(
                deps.db,
                event.attemptId,
                singleBuild.id,
              );
              await emitLogChunks({
                deps,
                buildId: singleBuild.id,
                evaluationId: evaluation.id,
                attemptId: validAttemptId,
                stream: event.stream,
                chunk: event.chunk,
                timestamp,
              });
              appendedChunks += 1;
            } else if (deps.onLogFrame) {
              await deps.onLogFrame(evaluation.id, {
                type: "data",
                cursor: 0,
                stream: event.stream,
                chunk: event.chunk,
                timestamp,
              });
            }
          } else if (event.failureMessage && deps.onLogFrame) {
            await deps.onLogFrame(evaluation.id, {
              type: "data",
              cursor: 0,
              stream: event.stream,
              chunk: `${event.failureMessage}\n`,
              timestamp,
            });
          }
          continue;
        }
        const validAttemptId = await resolveValidAttemptId(
          deps.db,
          event.attemptId,
          targetBuild.id,
        );
        if (event.status && targetBuild.currentAttemptId !== null) {
          if (validAttemptId !== targetBuild.currentAttemptId) {
            return c.json({ error: "status event does not match current active attempt" }, 403);
          }
        }
        if (validAttemptId) {
          await recordAttemptHeartbeat(deps.db, { attemptId: validAttemptId, timestamp });
        }
        if (event.chunk && event.chunk.length > 0) {
          await emitLogChunks({
            deps,
            buildId: targetBuild.id,
            evaluationId: evaluation.id,
            attemptId: validAttemptId,
            stream: event.stream,
            chunk: event.chunk,
            timestamp,
          });
          appendedChunks += 1;
        }
        if (event.status) {
          if (terminalStatusSet.has(event.status)) {
            const dag = await onBuildTerminal(deps.db, {
              buildId: targetBuild.id,
              status: event.status,
              finishedAt: timestamp,
            });
            for (const id of dag.unblockedBuildIds) {
              unblockedBuildIds.add(id);
            }
            for (const id of dag.dependencyFailedBuildIds) {
              dependencyFailedBuildIds.add(id);
            }
            if (validAttemptId) {
              const attemptStatus =
                event.status === "succeeded" || event.status === "cached"
                  ? "succeeded"
                  : event.status === "cancelled"
                    ? "cancelled"
                    : event.status === "aborted_infra"
                      ? "infra_error"
                      : "build_error";
              await completeAttempt(deps.db, {
                attemptId: validAttemptId,
                status: attemptStatus,
                failureKind: event.failureKind ?? null,
                failureMessage: event.failureMessage ?? null,
                exitCode: event.exitCode ?? null,
                finishedAt: timestamp,
              });
            }
            await deps.onBuildTerminal?.({
              buildId: targetBuild.id,
              status: event.status,
              ...dag,
            });
          } else {
            await deps.db.run("UPDATE builds SET status = ?, updated_at = ? WHERE id = ?", [
              event.status,
              timestamp,
              targetBuild.id,
            ]);
          }
          updatedBuilds += 1;
        }
      }
    } catch (error) {
      if (error instanceof LogQuotaExceededError) {
        return c.json({ error: error.message }, 413);
      }
      throw error;
    }

    return c.json({
      ok: true,
      appendedChunks,
      updatedBuilds,
      evalEventsRecorded,
      unblockedBuildIds: [...unblockedBuildIds],
      dependencyFailedBuildIds: [...dependencyFailedBuildIds],
    });
  });

  app.post("/api/v1/ingest/complete", async (c) => {
    const auth = await authorizeGithubOidc(deps, c.req.header("authorization"));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxCompleteBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(extendedIngestCompleteSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid complete payload" }, 400);
    }
    const body = parsed.output;
    const foundEvaluation = await getEvaluationWithOidc(deps.db, body.evaluationId);
    if (!foundEvaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const { evaluation, oidcBinding } = foundEvaluation;
    if (evaluation.projectId !== auth.project.id) {
      return c.json({ error: "evaluation does not belong to authenticated repository" }, 403);
    }
    if (!oidcBindingMatches(oidcBinding, auth.oidcBinding)) {
      return c.json({ error: "evaluation is not bound to authenticated OIDC workflow run" }, 403);
    }

    const finishedAt = body.finishedAt ?? Date.now();
    const detectedFailure =
      body.status === "failed"
        ? (body.failureKind ??
          classifyNixFailure(
            body.logTail ?? body.failureMessage ?? body.evalError ?? "",
            body.exitCode,
          ))
        : null;

    if (body.attemptId && body.buildId) {
      const attemptRow = await deps.db.first<AttemptLookupRow>(
        "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ? AND build_id = ?",
        [body.attemptId, body.buildId],
      );
      if (attemptRow) {
        const attemptStatus =
          body.status === "succeeded"
            ? "succeeded"
            : body.status === "cancelled"
              ? "cancelled"
              : detectedFailure !== null && detectedFailure !== "drv_failed"
                ? "infra_error"
                : "build_error";
        await completeAttempt(deps.db, {
          attemptId: attemptRow.id,
          status: attemptStatus,
          failureKind: detectedFailure,
          failureMessage: body.failureMessage ?? body.evalError ?? null,
          exitCode: body.exitCode ?? null,
          finishedAt,
        });
      }
    }

    let fallbackResult: {
      dispatchedFallback: boolean;
      fallbackAttemptId: string | null;
      fallbackProviderId: string | null;
    } = {
      dispatchedFallback: false,
      fallbackAttemptId: null,
      fallbackProviderId: null,
    };

    let unblockedBuildIds: string[] = [];
    let dependencyFailedBuildIds: string[] = [];
    if (body.buildId && body.status === "failed" && detectedFailure !== null) {
      const targetBuild = await getBuildById(deps.db, body.buildId);
      if (
        targetBuild &&
        targetBuild.evaluationId === evaluation.id &&
        !terminalStatusSet.has(targetBuild.status) &&
        targetBuild.currentAttemptId === null &&
        !targetBuild.drvPath.startsWith("job:gha:") &&
        !targetBuild.drvPath.startsWith("fallback:gha:")
      ) {
        const finalized = await finalizeBuildOrFallback({
          deps,
          build: targetBuild,
          evaluation,
          projectSlug: auth.project.slug,
          failureKind: detectedFailure,
          finishedAt,
        });
        unblockedBuildIds = finalized.unblockedBuildIds;
        dependencyFailedBuildIds = finalized.dependencyFailedBuildIds;
        fallbackResult = {
          dispatchedFallback: finalized.dispatchedFallback,
          fallbackAttemptId: finalized.fallbackAttemptId,
          fallbackProviderId: finalized.fallbackProviderId,
        };
      }
    }

    if (body.buildId !== undefined || fallbackResult.dispatchedFallback) {
      await reconcileEvaluationStatusFromBuilds({
        db: deps.db,
        evaluationId: evaluation.id,
        fallbackStatus: fallbackResult.dispatchedFallback ? "running" : body.status,
        evalError: body.evalError ?? null,
        finishedAt,
      });
    } else {
      await deps.db.run(
        `UPDATE evaluations
         SET status = ?,
             eval_error = CASE WHEN ? IS NOT NULL THEN ? WHEN ? IN ('running', 'failed') THEN eval_error ELSE NULL END,
             finished_at = ?
         WHERE id = ?`,
        [
          body.status,
          body.evalError ?? null,
          body.evalError ?? null,
          body.status,
          finishedAt,
          evaluation.id,
        ],
      );
    }
    const builds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const updatedEval = (await getEvaluationById(deps.db, evaluation.id)) ?? evaluation;
    await deps.onEvaluationUpdated?.({
      evaluation: updatedEval,
      builds,
      ...(body.buildId !== undefined
        ? { changedBuildIds: [body.buildId, ...unblockedBuildIds, ...dependencyFailedBuildIds] }
        : {}),
    });
    return c.json({
      evaluation: updatedEval,
      builds,
      failureKind: detectedFailure,
      ...fallbackResult,
    });
  });

  app.post("/api/v1/attempts/claim", async (c) => {
    const claimSecret = deps.config.claimSecret;
    if (!claimSecret) {
      return c.json({ error: "claim token secret not configured" }, 503);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxAttemptClaimBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(claimAttemptRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid claim payload" }, 400);
    }
    const verified = await verifyClaimToken({ token: parsed.output.token, secret: claimSecret });
    if (!verified.valid) {
      return c.json({ error: `invalid claim token: ${verified.reason}` }, 401);
    }
    const attemptRow = await deps.db.first<AttemptLookupRow>(
      "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ?",
      [verified.payload.attemptId],
    );
    if (!attemptRow) {
      return c.json({ error: "attempt not found" }, 404);
    }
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
          parsed.output.runnerName ?? null,
          parsed.output.providerId ?? null,
          parsed.output.externalRunId ?? null,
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
    });
  });

  app.post("/api/v1/attempts/heartbeat", async (c) => {
    const claimSecret = deps.config.claimSecret;
    if (!claimSecret) {
      return c.json({ error: "claim token secret not configured" }, 503);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxAttemptHeartbeatBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(attemptHeartbeatRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid heartbeat payload" }, 400);
    }
    const verified = await verifyClaimToken({ token: parsed.output.token, secret: claimSecret });
    if (!verified.valid) {
      return c.json({ error: `invalid claim token: ${verified.reason}` }, 401);
    }
    const attemptRow = await deps.db.first<AttemptLookupRow>(
      "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ?",
      [verified.payload.attemptId],
    );
    if (!attemptRow) {
      return c.json({ error: "attempt not found" }, 404);
    }
    const timestamp = parsed.output.timestamp ?? Date.now();
    const updated = await recordAttemptHeartbeat(deps.db, {
      attemptId: attemptRow.id,
      timestamp,
    });
    if (!updated) {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (build && parsed.output.logChunk && parsed.output.logChunk.length > 0) {
      try {
        await emitLogChunks({
          deps,
          buildId: build.id,
          evaluationId: build.evaluationId,
          attemptId: attemptRow.id,
          stream: parsed.output.stream,
          chunk: parsed.output.logChunk,
          timestamp,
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
      (parsed.output.memoryMbUsed !== undefined || parsed.output.diskGbUsed !== undefined)
    ) {
      const safeMemory =
        parsed.output.memoryMbUsed !== undefined &&
        Number.isFinite(parsed.output.memoryMbUsed) &&
        parsed.output.memoryMbUsed > 0
          ? Math.min(parsed.output.memoryMbUsed, 131_072)
          : undefined;
      const safeDisk =
        parsed.output.diskGbUsed !== undefined &&
        Number.isFinite(parsed.output.diskGbUsed) &&
        parsed.output.diskGbUsed > 0
          ? Math.min(parsed.output.diskGbUsed, 2048)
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

  app.post("/api/v1/attempts/complete", async (c) => {
    const claimSecret = deps.config.claimSecret;
    if (!claimSecret) {
      return c.json({ error: "claim token secret not configured" }, 503);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxAttemptCompleteBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(extendedAttemptCompleteSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid complete payload" }, 400);
    }
    const body = parsed.output;
    const verified = await verifyClaimToken({ token: body.token, secret: claimSecret });
    if (!verified.valid) {
      return c.json({ error: `invalid claim token: ${verified.reason}` }, 401);
    }
    const attemptRow = await deps.db.first<AttemptLookupRow>(
      "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ?",
      [verified.payload.attemptId],
    );
    if (!attemptRow) {
      return c.json({ error: "attempt not found" }, 404);
    }
    if (attemptRow.status !== "dispatched" && attemptRow.status !== "running") {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (!build) {
      return c.json({ error: "build not found" }, 404);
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

    const finishedAt = body.finishedAt ?? Date.now();
    if (body.logChunk && body.logChunk.length > 0) {
      try {
        await emitLogChunks({
          deps,
          buildId: build.id,
          evaluationId: evaluation.id,
          attemptId: attemptRow.id,
          stream: body.status === "succeeded" ? "stdout" : "stderr",
          chunk: body.logChunk,
          timestamp: finishedAt,
        });
      } catch (error) {
        if (error instanceof LogQuotaExceededError) {
          return c.json({ error: error.message }, 413);
        }
        throw error;
      }
    }

    const failureKind: FailureKind | null =
      body.status === "succeeded" || body.status === "cancelled"
        ? null
        : (body.failureKind ??
          classifyNixFailure(body.logChunk ?? body.failureMessage ?? "", body.exitCode) ??
          (body.status === "build_error" ? "drv_failed" : "dispatch_error"));

    // Atomic transition prevents concurrent completions from dispatching duplicate fallbacks
    const claimTransition = await deps.db.run(
      `UPDATE attempts
       SET status = ?, failure_kind = ?, failure_message = ?, exit_code = ?, finished_at = ?
       WHERE id = ? AND status IN ('dispatched', 'running')`,
      [
        body.status,
        failureKind,
        body.failureMessage ?? null,
        body.exitCode ?? null,
        finishedAt,
        attemptRow.id,
      ],
    );
    if (claimTransition.changes === 0) {
      return c.json({ error: "attempt is already completed" }, 409);
    }
    const attemptsAfterUpdate = await listAttemptsForBuild(deps.db, build.id);
    const attempt = attemptsAfterUpdate.find((entry) => entry.id === attemptRow.id) ?? null;

    let buildStatus: BuildStatus;
    let dispatchedFallback = false;
    let fallbackAttemptId: string | null = null;
    let fallbackProviderId: string | null = null;
    let unblockedBuildIds: string[] = [];
    let dependencyFailedBuildIds: string[] = [];

    if (body.status === "succeeded") {
      if (body.outputs && body.outputs.length > 0) {
        await deps.db.batch(
          body.outputs.map((output) => ({
            sql: `INSERT INTO build_outputs (id, build_id, name, out_path, nar_hash, nar_size)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(build_id, name) DO UPDATE SET
                    out_path = excluded.out_path,
                    nar_hash = COALESCE(excluded.nar_hash, build_outputs.nar_hash),
                    nar_size = COALESCE(excluded.nar_size, build_outputs.nar_size)`,
            params: [
              crypto.randomUUID(),
              build.id,
              output.name,
              output.outPath,
              output.narHash ?? null,
              output.narSize ?? null,
            ],
          })),
        );
      }
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "succeeded",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "succeeded";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else if (body.status === "cancelled") {
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "cancelled",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "cancelled";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else if (body.status === "build_error" || failureKind === "drv_failed") {
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "failed_build",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "failed_build";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else {
      const finalized = await finalizeBuildOrFallback({
        deps,
        build,
        evaluation,
        projectSlug: project.slug,
        failureKind: failureKind ?? "dispatch_error",
        observedMemoryMb: body.memoryMbUsed,
        observedDiskGb: body.diskGbUsed,
        observedDurationSec: body.durationSec,
        finishedAt,
      });
      buildStatus = finalized.buildStatus;
      dispatchedFallback = finalized.dispatchedFallback;
      fallbackAttemptId = finalized.fallbackAttemptId;
      fallbackProviderId = finalized.fallbackProviderId;
      unblockedBuildIds = finalized.unblockedBuildIds;
      dependencyFailedBuildIds = finalized.dependencyFailedBuildIds;
    }

    const builds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const nextEvalStatus = deriveEvaluationStatusFromBuilds(builds);
    const isEvalTerminal =
      nextEvalStatus === "succeeded" ||
      nextEvalStatus === "failed" ||
      nextEvalStatus === "cancelled";
    await deps.db.run("UPDATE evaluations SET status = ?, finished_at = ? WHERE id = ?", [
      nextEvalStatus,
      isEvalTerminal ? finishedAt : null,
      evaluation.id,
    ]);
    if (isEvalTerminal && deps.onLogFrame) {
      // Emit eof only once the evaluation finishes so Attempt #1 -> #2 log streams stay stitched
      await deps.onLogFrame(evaluation.id, {
        type: "control",
        state: "eof",
      });
    }
    const updatedEval = (await getEvaluationById(deps.db, evaluation.id)) ?? evaluation;
    await deps.onEvaluationUpdated?.({
      evaluation: updatedEval,
      builds,
      changedBuildIds: [build.id, ...unblockedBuildIds, ...dependencyFailedBuildIds],
    });

    return c.json({
      attempt,
      buildStatus,
      failureKind,
      dispatchedFallback,
      fallbackAttemptId,
      fallbackProviderId,
      unblockedBuildIds,
      dependencyFailedBuildIds,
    });
  });

  return app;
}
