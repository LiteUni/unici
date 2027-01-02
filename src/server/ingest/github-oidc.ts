import { Hono } from "hono";
import * as v from "valibot";
import { toHydraNumericId } from "../../shared/hydra-id.ts";
import { classifyNixFailure } from "../../shared/nix-log.ts";
import {
  attemptCompleteRequestSchema,
  attemptEventsRequestSchema,
  attemptExpandPlanRequestSchema,
  attemptHeartbeatRequestSchema,
  claimAttemptRequestSchema,
  failureKindSchema,
  ingestCompleteRequestSchema,
  ingestEventItemSchema,
  ingestEventsRequestSchema,
  ingestPlanOutputSchema,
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
  setEvaluationFlakeLock,
  upsertBuildPlan,
  upsertJobset,
} from "../db/repository.ts";
import type { GitHubAppTokenProvider } from "../facades/github-checks.ts";
import { assignWorkflowsAndSteps, isTerminalEvaluationStatus } from "../facades/spindle/mapping.ts";
import { readBoundedJsonBody } from "../http/body.ts";
import { confirmGitHubRepoMetadata, resolveGitHubProject } from "./github-projects.ts";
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
  unfinishedDrvPaths: v.optional(v.array(v.string())),
});

const extendedAttemptEventItemSchema = v.object({
  ...ingestEventItemSchema.entries,
  outputs: v.optional(v.array(ingestPlanOutputSchema)),
});

const extendedAttemptEventsRequestSchema = v.object({
  ...attemptEventsRequestSchema.entries,
  events: v.pipe(v.array(extendedAttemptEventItemSchema), v.maxLength(100)),
});

export interface GithubIngestDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  caches?: readonly BinaryCache[];
  providers?: readonly ComputeProvider[];
  githubAppTokens?: GitHubAppTokenProvider;
  githubInstallationId?: string;
  githubApiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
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
  flake_lock: string | null;
  hydra_id: number | null;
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
    flakeLock: row.flake_lock,
    hydraId: row.hydra_id,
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
  let project = resolved.project;
  // Confirm GitHub default_branch before deriveOidcTrustTier runs so master repos are not treated as sandboxed
  if (resolved.autoCreated || project.defaultBranchConfirmed !== true) {
    let installationId = deps.githubInstallationId ?? deps.config.githubApp?.installationId ?? null;
    if (!installationId && deps.githubAppTokens) {
      try {
        installationId = await deps.githubAppTokens.resolveRepoInstallationId(repo);
      } catch {
        installationId = null;
      }
    }
    project = await confirmGitHubRepoMetadata({
      db: deps.db,
      project,
      repoFullName: repo,
      githubAppTokens: deps.githubAppTokens,
      installationId,
      apiBaseUrl: deps.githubApiBaseUrl,
      allowInsecureLocalhost: deps.allowInsecureLocalhost,
      fetchImpl: deps.fetchImpl,
    });
  }
  return {
    ok: true,
    claims,
    repo,
    oidcBinding: { repositoryId, runId, runAttempt, sha, ref },
    project,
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

interface LogQuotaTracker {
  evalBytes: number | null;
  buildBytes: Map<string, number>;
}

async function lookupLightBuildStep(
  db: SqlDatabase,
  evaluationId: string,
  buildId: string,
  attemptNo?: number,
): Promise<{ workflow: string; step: number } | null> {
  const rows = await db.all<{
    id: string;
    attr_path: string;
    system: string;
    status: BuildStatus;
    created_at: number;
    finished_at: number | null;
  }>(
    "SELECT id, attr_path, system, status, created_at, finished_at FROM builds WHERE evaluation_id = ?",
    [evaluationId],
  );
  if (rows.length === 0) {
    return null;
  }
  const plan = assignWorkflowsAndSteps(
    rows.map((row) => ({
      id: row.id,
      attrPath: row.attr_path,
      system: row.system,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    })),
  );
  const assignment = plan.stepByBuildId.get(buildId);
  if (!assignment) {
    return null;
  }
  const isSingleBuildWorkflow =
    !plan.collapsed && (plan.buildsByWorkflowId.get(assignment.workflowId)?.length ?? 0) === 1;
  return {
    workflow: assignment.workflowId,
    step:
      isSingleBuildWorkflow && attemptNo !== undefined && attemptNo > 1
        ? attemptNo
        : assignment.step,
  };
}

function resolveAttemptStep(
  workflowPlan: ReturnType<typeof assignWorkflowsAndSteps>,
  buildId: string,
  attemptNo: number,
): { workflow?: string; step?: number } {
  const assignment = workflowPlan.stepByBuildId.get(buildId);
  if (!assignment) {
    return {};
  }
  const isSingleBuildWorkflow =
    !workflowPlan.collapsed &&
    (workflowPlan.buildsByWorkflowId.get(assignment.workflowId)?.length ?? 0) === 1;
  return {
    workflow: assignment.workflowId,
    step: isSingleBuildWorkflow && attemptNo > 1 ? attemptNo : assignment.step,
  };
}

async function emitAttributedLogChunksBatch(params: {
  deps: GithubIngestDeps;
  evaluationId: string;
  stream: "stdout" | "stderr" | "system";
  timestamp: number;
  quota: LogQuotaTracker;
  entries: readonly {
    buildId: string;
    attemptId: string | null;
    chunk: string;
    workflow?: string;
    step?: number;
  }[];
}): Promise<number> {
  if (params.entries.length === 0) {
    return 0;
  }
  const distinctBuildIds = [...new Set(params.entries.map((entry) => entry.buildId))];
  const [evalBytes, ...fetchedBuildBytes] = await Promise.all([
    params.quota.evalBytes !== null
      ? Promise.resolve(params.quota.evalBytes)
      : getEvaluationLogBytes(params.deps.db, params.evaluationId),
    ...distinctBuildIds.map((buildId) => {
      const cached = params.quota.buildBytes.get(buildId);
      return cached !== undefined
        ? Promise.resolve(cached)
        : getBuildLogBytes(params.deps.db, buildId);
    }),
  ]);
  const buildTotals = new Map<string, number>();
  for (let i = 0; i < distinctBuildIds.length; i += 1) {
    buildTotals.set(distinctBuildIds[i]!, fetchedBuildBytes[i] ?? 0);
  }
  let nextEvalBytes = evalBytes;
  const rowsToInsert: Array<{
    buildId: string;
    attemptId: string | null;
    stream: "stdout" | "stderr" | "system";
    payload: string;
  }> = [];
  const frameMeta: Array<{
    slice: string;
    workflow?: string;
    step?: number;
  }> = [];

  for (const entry of params.entries) {
    const entryBytes = textEncoder.encode(entry.chunk).byteLength;
    const nextBuildBytes = (buildTotals.get(entry.buildId) ?? 0) + entryBytes;
    if (nextBuildBytes > maxBuildLogBytes) {
      throw new LogQuotaExceededError(`build log quota exceeded (${maxBuildLogBytes} bytes)`);
    }
    nextEvalBytes += entryBytes;
    if (nextEvalBytes > maxEvaluationLogBytes) {
      throw new LogQuotaExceededError(
        `evaluation log quota exceeded (${maxEvaluationLogBytes} bytes)`,
      );
    }
    buildTotals.set(entry.buildId, nextBuildBytes);
    for (const slice of splitUtf8Chunks(entry.chunk, maxLogChunkBytes)) {
      rowsToInsert.push({
        buildId: entry.buildId,
        attemptId: entry.attemptId,
        stream: params.stream,
        payload: slice,
      });
      frameMeta.push({
        slice,
        ...(entry.workflow !== undefined ? { workflow: entry.workflow } : {}),
        ...(entry.step !== undefined ? { step: entry.step } : {}),
      });
    }
  }

  const chunkIds = await appendLogChunksBatch(params.deps.db, rowsToInsert);
  for (const [buildId, total] of buildTotals) {
    params.quota.buildBytes.set(buildId, total);
  }
  params.quota.evalBytes = nextEvalBytes;

  const frames: SpindleLogFrame[] = frameMeta.map((meta, index) => ({
    type: "data",
    cursor: chunkIds[index] ?? 0,
    stream: params.stream,
    chunk: meta.slice,
    timestamp: params.timestamp,
    ...(meta.workflow !== undefined ? { workflow: meta.workflow } : {}),
    ...(meta.step !== undefined ? { step: meta.step } : {}),
  }));
  if (params.deps.onLogFrames) {
    await params.deps.onLogFrames(params.evaluationId, frames);
  } else if (params.deps.onLogFrame) {
    for (const frame of frames) {
      await params.deps.onLogFrame(params.evaluationId, frame);
    }
  }
  return params.entries.length;
}

async function emitLogChunks(params: {
  deps: GithubIngestDeps;
  buildId: string;
  evaluationId: string;
  attemptId?: string | null;
  stream: "stdout" | "stderr" | "system";
  chunk: string;
  timestamp: number;
  workflow?: string;
  step?: number;
  quota?: LogQuotaTracker;
}): Promise<number> {
  const totalBytes = textEncoder.encode(params.chunk).byteLength;
  let buildBytes: number;
  let evalBytes: number;
  if (params.quota) {
    const cachedBuildBytes = params.quota.buildBytes.get(params.buildId);
    const [fetchedBuildBytes, fetchedEvalBytes] = await Promise.all([
      cachedBuildBytes !== undefined
        ? Promise.resolve(cachedBuildBytes)
        : getBuildLogBytes(params.deps.db, params.buildId),
      params.quota.evalBytes !== null
        ? Promise.resolve(params.quota.evalBytes)
        : getEvaluationLogBytes(params.deps.db, params.evaluationId),
    ]);
    buildBytes = fetchedBuildBytes;
    evalBytes = fetchedEvalBytes;
  } else {
    [buildBytes, evalBytes] = await Promise.all([
      getBuildLogBytes(params.deps.db, params.buildId),
      getEvaluationLogBytes(params.deps.db, params.evaluationId),
    ]);
  }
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
  if (params.quota) {
    params.quota.buildBytes.set(params.buildId, buildBytes + totalBytes);
    params.quota.evalBytes = evalBytes + totalBytes;
  }
  const frames: SpindleLogFrame[] = slices.map((slice, index) => ({
    type: "data",
    cursor: chunkIds[index] ?? 0,
    stream: params.stream,
    chunk: slice,
    timestamp: params.timestamp,
    ...(params.workflow !== undefined ? { workflow: params.workflow } : {}),
    ...(params.step !== undefined ? { step: params.step } : {}),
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

function extractNixStoreDrvPath(line: string): string | null {
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const start = line.indexOf("/nix/store/", searchFrom);
    if (start === -1) {
      return null;
    }
    const end = line.indexOf(".drv", start + "/nix/store/".length);
    if (end === -1) {
      return null;
    }
    const candidate = line.slice(start, end + ".drv".length);
    if (!candidate.includes(" ") && !candidate.includes("'") && !candidate.includes('"')) {
      return candidate;
    }
    searchFrom = start + "/nix/store/".length;
  }
  return null;
}

function stripVersionSuffix(nixName: string): string {
  const parts = nixName.split("-");
  if (parts.length < 2) {
    return nixName;
  }
  const last = parts[parts.length - 1]!;
  const firstCode = last.charCodeAt(0);
  if (firstCode >= 48 && firstCode <= 57) {
    return parts.slice(0, -1).join("-");
  }
  return nixName;
}

function buildUniqueLogPrefixMap(builds: readonly Build[]): Map<string, Build> {
  const candidates = builds.filter((build) => !build.isCached && build.status !== "cached");
  const pool = candidates.length > 0 ? candidates : builds;
  const counts = new Map<string, Build[]>();
  const addKey = (key: string, build: Build) => {
    if (key.length === 0) {
      return;
    }
    const group = counts.get(key) ?? [];
    if (!group.includes(build)) {
      group.push(build);
      counts.set(key, group);
    }
  };
  for (const build of pool) {
    addKey(build.nixName, build);
    addKey(stripVersionSuffix(build.nixName), build);
  }
  const unique = new Map<string, Build>();
  for (const [key, group] of counts) {
    if (group.length === 1) {
      unique.set(key, group[0]!);
    }
  }
  return unique;
}

function attributeChunkToBuilds(params: {
  chunk: string;
  builds: readonly Build[];
  buildByDrv: ReadonlyMap<string, Build>;
}): Array<{ build: Build; chunk: string }> {
  const { chunk, builds, buildByDrv } = params;
  if (builds.length === 0) {
    return [];
  }
  if (builds.length === 1) {
    return [{ build: builds[0]!, chunk }];
  }
  const fallbackBuild =
    builds.find((build) => build.status === "failed_build" || build.status === "aborted_infra") ??
    builds.find((build) => !build.isCached && build.status !== "cached") ??
    builds[0]!;
  const prefixMap = buildUniqueLogPrefixMap(builds);
  const rawLines = chunk.split("\n");
  const hasTrailingNewline = rawLines.length > 1 && rawLines[rawLines.length - 1] === "";
  if (hasTrailingNewline) {
    rawLines.pop();
  }

  const groups: Array<{ build: Build; lines: string[] }> = [];
  let activeBuild = fallbackBuild;

  for (const line of rawLines) {
    let matched: Build | undefined;
    if (line.startsWith("@nix ")) {
      try {
        const payload = JSON.parse(line.slice("@nix ".length)) as {
          drv?: unknown;
          drvPath?: unknown;
          fields?: unknown;
        };
        if (typeof payload.drvPath === "string") {
          matched = buildByDrv.get(payload.drvPath);
        } else if (typeof payload.drv === "string") {
          matched = buildByDrv.get(payload.drv);
        } else if (Array.isArray(payload.fields)) {
          for (const field of payload.fields) {
            if (typeof field === "string") {
              const drv = extractNixStoreDrvPath(field);
              if (drv && buildByDrv.has(drv)) {
                matched = buildByDrv.get(drv);
                break;
              }
            }
          }
        }
      } catch {
        // Leave unparseable @nix lines on the active build
      }
    } else {
      const drv = extractNixStoreDrvPath(line);
      if (drv && buildByDrv.has(drv)) {
        matched = buildByDrv.get(drv);
      } else {
        const sepIdx = line.indexOf("> ");
        if (sepIdx > 0 && sepIdx <= 80) {
          const prefix = line.slice(0, sepIdx).trim();
          matched = prefixMap.get(prefix);
        }
      }
    }

    const lineBuild = matched ?? activeBuild;
    if (matched) {
      activeBuild = matched;
    }
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.build.id === lineBuild.id) {
      lastGroup.lines.push(line);
    } else {
      groups.push({ build: lineBuild, lines: [line] });
    }
  }

  return groups.map((group, index) => ({
    build: group.build,
    chunk: group.lines.join("\n") + (hasTrailingNewline || index < groups.length - 1 ? "\n" : ""),
  }));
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
    const workflowPlan = assignWorkflowsAndSteps(existingBuilds);
    const validAttemptCache = new Map<string, string | null>();
    const lookupValidAttemptId = async (
      attemptId: string | undefined,
      buildId: string,
    ): Promise<string | null> => {
      if (!attemptId) {
        return null;
      }
      const cacheKey = `${attemptId}\0${buildId}`;
      if (validAttemptCache.has(cacheKey)) {
        return validAttemptCache.get(cacheKey) ?? null;
      }
      const resolved = await resolveValidAttemptId(deps.db, attemptId, buildId);
      validAttemptCache.set(cacheKey, resolved);
      return resolved;
    };
    // Validate attempt ownership across the whole batch before mutating any rows
    for (const event of parsed.output.events) {
      if (!event.status) {
        continue;
      }
      const targetBuild = event.buildId
        ? buildById.get(event.buildId)
        : event.drvPath
          ? buildByDrv.get(event.drvPath)
          : undefined;
      if (!targetBuild || targetBuild.currentAttemptId === null) {
        continue;
      }
      const validAttemptId = await lookupValidAttemptId(event.attemptId, targetBuild.id);
      if (validAttemptId !== targetBuild.currentAttemptId) {
        return c.json({ error: "status event does not match current active attempt" }, 403);
      }
    }
    let appendedChunks = 0;
    let updatedBuilds = 0;
    let evalEventsRecorded = 0;
    const unblockedBuildIds = new Set<string>();
    const dependencyFailedBuildIds = new Set<string>();
    const quota: LogQuotaTracker = { evalBytes: null, buildBytes: new Map<string, number>() };
    const pendingTerminal: Array<{
      buildId: string;
      status: BuildStatus;
      finishedAt: number;
      validAttemptId: string | null;
      failureKind: FailureKind | null;
      failureMessage: string | null;
      exitCode: number | null;
    }> = [];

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
            if (existingBuilds.length > 0) {
              const attributed = attributeChunkToBuilds({
                chunk: event.chunk,
                builds: existingBuilds,
                buildByDrv,
              });
              const batchEntries: Array<{
                buildId: string;
                attemptId: string | null;
                chunk: string;
                workflow?: string;
                step?: number;
              }> = [];
              for (const entry of attributed) {
                const validAttemptId = await lookupValidAttemptId(event.attemptId, entry.build.id);
                const assignment = workflowPlan.stepByBuildId.get(entry.build.id);
                batchEntries.push({
                  buildId: entry.build.id,
                  attemptId: validAttemptId,
                  chunk: entry.chunk,
                  ...(assignment ? { workflow: assignment.workflowId, step: assignment.step } : {}),
                });
              }
              appendedChunks += await emitAttributedLogChunksBatch({
                deps,
                evaluationId: evaluation.id,
                stream: event.stream,
                timestamp,
                quota,
                entries: batchEntries,
              });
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
        const validAttemptId = await lookupValidAttemptId(event.attemptId, targetBuild.id);
        if (validAttemptId) {
          await recordAttemptHeartbeat(deps.db, { attemptId: validAttemptId, timestamp });
        }
        if (event.chunk && event.chunk.length > 0) {
          const assignment = workflowPlan.stepByBuildId.get(targetBuild.id);
          await emitLogChunks({
            deps,
            buildId: targetBuild.id,
            evaluationId: evaluation.id,
            attemptId: validAttemptId,
            stream: event.stream,
            chunk: event.chunk,
            timestamp,
            workflow: assignment?.workflowId,
            step: assignment?.step,
            quota,
          });
          appendedChunks += 1;
        }
        if (event.status) {
          if (terminalStatusSet.has(event.status)) {
            pendingTerminal.push({
              buildId: targetBuild.id,
              status: event.status,
              finishedAt: timestamp,
              validAttemptId,
              failureKind: event.failureKind ?? null,
              failureMessage: event.failureMessage ?? null,
              exitCode: event.exitCode ?? null,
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

      if (pendingTerminal.length > 0) {
        // Persist all terminal transitions first so DAG propagation runs once per batch
        const lastTerminal = pendingTerminal[pendingTerminal.length - 1]!;
        if (pendingTerminal.length > 1) {
          await deps.db.batch(
            pendingTerminal.slice(0, -1).map((entry) => ({
              sql: `UPDATE builds
                    SET status = ?, updated_at = ?, finished_at = ?
                    WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
              params: [entry.status, entry.finishedAt, entry.finishedAt, entry.buildId],
            })),
          );
        }
        const dag = await onBuildTerminal(deps.db, {
          buildId: lastTerminal.buildId,
          status: lastTerminal.status,
          finishedAt: lastTerminal.finishedAt,
        });
        for (const id of dag.unblockedBuildIds) {
          unblockedBuildIds.add(id);
        }
        for (const id of dag.dependencyFailedBuildIds) {
          dependencyFailedBuildIds.add(id);
        }
        for (let i = 0; i < pendingTerminal.length; i += 1) {
          const entry = pendingTerminal[i]!;
          if (entry.validAttemptId) {
            const attemptStatus =
              entry.status === "succeeded" || entry.status === "cached"
                ? "succeeded"
                : entry.status === "cancelled"
                  ? "cancelled"
                  : entry.status === "aborted_infra"
                    ? "infra_error"
                    : "build_error";
            await completeAttempt(deps.db, {
              attemptId: entry.validAttemptId,
              status: attemptStatus,
              failureKind: entry.failureKind,
              failureMessage: entry.failureMessage,
              exitCode: entry.exitCode,
              finishedAt: entry.finishedAt,
            });
          }
          await deps.onBuildTerminal?.({
            buildId: entry.buildId,
            status: entry.status,
            ...(i === pendingTerminal.length - 1
              ? dag
              : { unblockedBuildIds: [], dependencyFailedBuildIds: [] }),
          });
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

    // Keep failed/cancelled terminal when completing without buildId even if builds remain queued/running
    if (
      body.buildId !== undefined ||
      fallbackResult.dispatchedFallback ||
      body.status === "succeeded"
    ) {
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
    if (
      !isTerminalEvaluationStatus(evaluation.status) &&
      isTerminalEvaluationStatus(updatedEval.status) &&
      deps.onLogFrame
    ) {
      const terminalBuild =
        (body.buildId !== undefined ? builds.find((b) => b.id === body.buildId) : undefined) ??
        builds[builds.length - 1];
      const terminalPlan = terminalBuild ? assignWorkflowsAndSteps(builds) : null;
      const terminalStep =
        terminalBuild && terminalPlan
          ? terminalPlan.stepByBuildId.get(terminalBuild.id)
          : undefined;
      await deps.onLogFrame(evaluation.id, {
        type: "control",
        state: "eof",
        outcome: updatedEval.status === "succeeded" ? "success" : "failed",
        ...(terminalStep
          ? {
              workflow: terminalStep.workflowId,
              step: terminalStep.step,
              kind: "user",
              message: terminalBuild?.nixName ?? terminalBuild?.attrPath ?? "Step completed",
            }
          : {}),
      });
    }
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
      commitSha: evaluation.commitSha,
      gitRef: evaluation.gitRef,
      flakeRef: evaluation.flakeRef,
      repoUrl: project.repo_url,
    });
  });

  app.post("/api/v1/attempts/expand-plan", async (c) => {
    const claimSecret = deps.config.claimSecret;
    if (!claimSecret) {
      return c.json({ error: "claim token secret not configured" }, 503);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxPlanBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(attemptExpandPlanRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid expand-plan payload" }, 400);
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

  app.post("/api/v1/attempts/events", async (c) => {
    const claimSecret = deps.config.claimSecret;
    if (!claimSecret) {
      return c.json({ error: "claim token secret not configured" }, 503);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxEventsBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(extendedAttemptEventsRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid attempt events payload" }, 400);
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
    if (attemptRow.status !== "dispatched" && attemptRow.status !== "running") {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const attemptBuild = await getBuildById(deps.db, attemptRow.build_id);
    if (!attemptBuild) {
      return c.json({ error: "build not found" }, 404);
    }
    if (attemptBuild.currentAttemptId !== attemptRow.id) {
      return c.json({ error: "attempt is no longer active for this build" }, 409);
    }
    const evaluation = await getEvaluationById(deps.db, attemptBuild.evaluationId);
    if (!evaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }

    const existingBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const buildById = new Map(existingBuilds.map((b) => [b.id, b]));
    const buildByDrv = new Map(existingBuilds.map((b) => [b.drvPath, b]));
    const workflowPlan = assignWorkflowsAndSteps(existingBuilds);
    for (const event of parsed.output.events) {
      const targetBuild = event.buildId
        ? buildById.get(event.buildId)
        : event.drvPath
          ? buildByDrv.get(event.drvPath)
          : attemptBuild;
      if (
        targetBuild &&
        targetBuild.currentAttemptId !== null &&
        targetBuild.currentAttemptId !== attemptRow.id
      ) {
        return c.json({ error: "event does not match current active attempt" }, 403);
      }
    }

    await recordAttemptHeartbeat(deps.db, { attemptId: attemptRow.id, timestamp: Date.now() });
    let appendedChunks = 0;
    let updatedBuilds = 0;
    const changedBuildIds = new Set<string>();
    const unblockedBuildIds = new Set<string>();
    const dependencyFailedBuildIds = new Set<string>();
    const quota: LogQuotaTracker = { evalBytes: null, buildBytes: new Map<string, number>() };
    const pendingTerminal: Array<{
      buildId: string;
      status: BuildStatus;
      finishedAt: number;
    }> = [];

    try {
      for (const event of parsed.output.events) {
        const timestamp = event.timestamp ?? Date.now();
        const targetBuild = event.buildId
          ? buildById.get(event.buildId)
          : event.drvPath
            ? buildByDrv.get(event.drvPath)
            : attemptBuild;
        if (!targetBuild) {
          if (event.chunk && event.chunk.length > 0 && deps.onLogFrame) {
            await deps.onLogFrame(evaluation.id, {
              type: "data",
              cursor: 0,
              stream: event.stream,
              chunk: event.chunk,
              timestamp,
            });
          }
          continue;
        }
        if (event.chunk && event.chunk.length > 0) {
          const targetStep = resolveAttemptStep(
            workflowPlan,
            targetBuild.id,
            attemptRow.attempt_no,
          );
          await emitLogChunks({
            deps,
            buildId: targetBuild.id,
            evaluationId: evaluation.id,
            attemptId: attemptRow.id,
            stream: event.stream,
            chunk: event.chunk,
            timestamp,
            workflow: targetStep.workflow ?? targetBuild.attrPath.replaceAll("/", ":"),
            step: targetStep.step,
            quota,
          });
          appendedChunks += 1;
        }
        if (event.outputs && event.outputs.length > 0) {
          await deps.db.batch(
            event.outputs.map((output) => ({
              sql: `INSERT INTO build_outputs (id, build_id, name, out_path, nar_hash, nar_size)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(build_id, name) DO UPDATE SET
                      out_path = excluded.out_path,
                      nar_hash = COALESCE(excluded.nar_hash, build_outputs.nar_hash),
                      nar_size = COALESCE(excluded.nar_size, build_outputs.nar_size)`,
              params: [
                crypto.randomUUID(),
                targetBuild.id,
                output.name,
                output.outPath,
                output.narHash ?? null,
                output.narSize ?? null,
              ],
            })),
          );
        }
        if (event.status) {
          if (terminalStatusSet.has(event.status)) {
            pendingTerminal.push({
              buildId: targetBuild.id,
              status: event.status,
              finishedAt: timestamp,
            });
            changedBuildIds.add(targetBuild.id);
          } else {
            await deps.db.run("UPDATE builds SET status = ?, updated_at = ? WHERE id = ?", [
              event.status,
              timestamp,
              targetBuild.id,
            ]);
            changedBuildIds.add(targetBuild.id);
          }
          updatedBuilds += 1;
        }
      }

      if (pendingTerminal.length > 0) {
        const lastTerminal = pendingTerminal[pendingTerminal.length - 1]!;
        if (pendingTerminal.length > 1) {
          await deps.db.batch(
            pendingTerminal.slice(0, -1).map((entry) => ({
              sql: `UPDATE builds
                    SET status = ?, updated_at = ?, finished_at = ?
                    WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
              params: [entry.status, entry.finishedAt, entry.finishedAt, entry.buildId],
            })),
          );
        }
        const dag = await onBuildTerminal(deps.db, {
          buildId: lastTerminal.buildId,
          status: lastTerminal.status,
          finishedAt: lastTerminal.finishedAt,
        });
        for (const id of dag.unblockedBuildIds) {
          unblockedBuildIds.add(id);
          changedBuildIds.add(id);
        }
        for (const id of dag.dependencyFailedBuildIds) {
          dependencyFailedBuildIds.add(id);
          changedBuildIds.add(id);
        }
        for (let i = 0; i < pendingTerminal.length; i += 1) {
          const entry = pendingTerminal[i]!;
          await deps.onBuildTerminal?.({
            buildId: entry.buildId,
            status: entry.status,
            ...(i === pendingTerminal.length - 1
              ? dag
              : { unblockedBuildIds: [], dependencyFailedBuildIds: [] }),
          });
        }
      }
    } catch (error) {
      if (error instanceof LogQuotaExceededError) {
        return c.json({ error: error.message }, 413);
      }
      throw error;
    }

    if (changedBuildIds.size > 0 && deps.onEvaluationUpdated) {
      const refreshedBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
      await deps.onEvaluationUpdated({
        evaluation,
        builds: refreshedBuilds,
        changedBuildIds: [...changedBuildIds],
      });
    }

    return c.json({
      ok: true,
      appendedChunks,
      updatedBuilds,
      unblockedBuildIds: [...unblockedBuildIds],
      dependencyFailedBuildIds: [...dependencyFailedBuildIds],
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
          stream: parsed.output.stream,
          chunk: parsed.output.logChunk,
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
        const targetStep = await lookupLightBuildStep(
          deps.db,
          evaluation.id,
          build.id,
          attemptRow.attempt_no,
        );
        await emitLogChunks({
          deps,
          buildId: build.id,
          evaluationId: evaluation.id,
          attemptId: attemptRow.id,
          stream: body.status === "succeeded" ? "stdout" : "stderr",
          chunk: body.logChunk,
          timestamp: finishedAt,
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

      // Retry or abort unfinished synthetic-fallback siblings so they are never stranded queued/running
      if (body.unfinishedDrvPaths && body.unfinishedDrvPaths.length > 0) {
        const evalBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
        const siblingSet = new Set(body.unfinishedDrvPaths);
        for (const sibling of evalBuilds) {
          if (
            sibling.id === build.id ||
            !siblingSet.has(sibling.drvPath) ||
            sibling.currentAttemptId !== null ||
            terminalStatusSet.has(sibling.status)
          ) {
            continue;
          }
          if (dispatchedFallback) {
            await finalizeBuildOrFallback({
              deps,
              build: sibling,
              evaluation,
              projectSlug: project.slug,
              failureKind: failureKind ?? "dispatch_error",
              finishedAt,
            });
          } else {
            const siblingDag = await onBuildTerminal(deps.db, {
              buildId: sibling.id,
              status: "aborted_infra",
              finishedAt,
            });
            await deps.onBuildTerminal?.({
              buildId: sibling.id,
              status: "aborted_infra",
              ...siblingDag,
            });
            unblockedBuildIds.push(...siblingDag.unblockedBuildIds);
            dependencyFailedBuildIds.push(...siblingDag.dependencyFailedBuildIds);
          }
        }
      }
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
      const terminalStep = resolveAttemptStep(
        assignWorkflowsAndSteps(builds),
        build.id,
        attemptRow.attempt_no,
      );
      // Emit eof only once the evaluation finishes so Attempt #1 -> #2 log streams stay stitched
      await deps.onLogFrame(evaluation.id, {
        type: "control",
        state: "eof",
        outcome: nextEvalStatus === "succeeded" ? "success" : "failed",
        ...(terminalStep.workflow !== undefined && terminalStep.step !== undefined
          ? {
              workflow: terminalStep.workflow,
              step: terminalStep.step,
              kind: "user",
              message: `Attempt #${attemptRow.attempt_no} · ${attempt?.providerId ?? "runner"}`,
            }
          : {}),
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
