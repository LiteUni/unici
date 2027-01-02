import {
  terminalBuildStatuses,
  type Build,
  type BuildStatus,
  type Evaluation,
  type Project,
  type SpindleLogFrame,
  type TrustTier,
} from "@unici/shared";
import type { BinaryCache } from "../../caches/binary-cache.ts";
import type { LoadedConfig } from "../../config/config.ts";
import { verifyRs256Jwt, type JwtClaims } from "../../crypto/jwt.ts";
import type { SqlDatabase } from "../../db/database.ts";
import { mapEvaluation, type EvaluationRow } from "../../db/mappers.ts";
import type { GitHubAppTokenProvider } from "../../facades/github-checks.ts";
import type { ComputeProvider } from "../../providers/provider.ts";
import type { dispatchFallback } from "../../scheduler/router.ts";
import { confirmGitHubRepoMetadata, resolveGitHubProject } from "../github-projects.ts";

export const maxLogChunkBytes = 64 * 1024;
export const maxBuildLogBytes = 8 * 1024 * 1024;
export const maxEvaluationLogBytes = 32 * 1024 * 1024;
export const maxPlanBodyBytes = 4 * 1024 * 1024;
export const maxEventsBodyBytes = 2 * 1024 * 1024;
export const maxCompleteBodyBytes = 512 * 1024;
export const maxAttemptClaimBodyBytes = 64 * 1024;
export const maxAttemptHeartbeatBodyBytes = 512 * 1024;
export const maxAttemptCompleteBodyBytes = 2 * 1024 * 1024;
export const defaultHeartbeatIntervalSec = 30;
export const defaultMaxAttempts = 3;
export const terminalStatusSet = new Set<BuildStatus>(terminalBuildStatuses);

export class LogQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogQuotaExceededError";
  }
}

export interface LogQuotaTracker {
  evalBytes: number | null;
  buildBytes: Map<string, number>;
}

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

export interface OidcBinding {
  repositoryId: string;
  runId: string;
  runAttempt: string;
  sha: string;
  ref: string;
}

export interface OidcEvaluationRow extends EvaluationRow {
  oidc_repository_id: string | null;
  oidc_run_id: string | null;
  oidc_run_attempt: string | null;
  oidc_sha: string | null;
  oidc_ref: string | null;
}

export interface EvaluationWithOidc {
  evaluation: Evaluation;
  oidcBinding: OidcBinding | null;
}

export interface AttemptLookupRow {
  id: string;
  build_id: string;
  attempt_no: number;
  provider_id: string | null;
  runner_name: string | null;
  external_run_id: string | null;
  status: string;
}

export interface ProjectSlugRow {
  id: string;
  slug: string;
  repo_url: string;
  default_branch: string;
  enabled: number;
}

export function extractBearerToken(headerValue: string | undefined): string | null {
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

export function stringClaim(claims: JwtClaims, key: string): string | null {
  const value = (claims as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function isMainBranchRef(gitRef: string | null | undefined, defaultBranch: string): boolean {
  if (!gitRef) {
    return false;
  }
  return gitRef === defaultBranch || gitRef === `refs/heads/${defaultBranch}`;
}

export function deriveOidcTrustTier(params: {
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

function mapOidcBindingRow(row: OidcEvaluationRow): OidcBinding | null {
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

export function oidcBindingMatches(stored: OidcBinding | null, caller: OidcBinding): boolean {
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

export async function getEvaluationWithOidc(
  db: SqlDatabase,
  evaluationId: string,
): Promise<EvaluationWithOidc | null> {
  const row = await db.first<OidcEvaluationRow>("SELECT * FROM evaluations WHERE id = ?", [
    evaluationId,
  ]);
  return row ? { evaluation: mapEvaluation(row), oidcBinding: mapOidcBindingRow(row) } : null;
}

export async function getEvaluationById(
  db: SqlDatabase,
  evaluationId: string,
): Promise<Evaluation | null> {
  const found = await getEvaluationWithOidc(db, evaluationId);
  return found ? found.evaluation : null;
}

export async function authorizeGithubOidc(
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

export async function resolveValidAttemptId(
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

export async function findAttemptById(
  db: SqlDatabase,
  attemptId: string,
): Promise<AttemptLookupRow | null> {
  return db.first<AttemptLookupRow>(
    "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ?",
    [attemptId],
  );
}
