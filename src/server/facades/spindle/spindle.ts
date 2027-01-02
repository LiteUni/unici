import { Hono } from "hono";
import * as v from "valibot";
import { decodeUtf8 } from "../../../shared/encoding.ts";
import type { LoadedConfig } from "../../config/config.ts";
import { encodeAtprotoEventFrame } from "../../crypto/cbor.ts";
import {
  buildDidWebDocument,
  exportP256PublicKeyIdentity,
  importEs256PrivateKey,
} from "../../crypto/jwt.ts";
import { encryptSpindleSecret, resolveSpindleSecretMaster } from "../../crypto/secret-box.ts";
import type { SqlDatabase } from "../../db/database.ts";
import type { LogChunkRecord } from "../../db/repository.ts";
import {
  addEvalBinding,
  deleteSpindleSecret,
  findOrCreateEvaluation,
  getProjectByRepoDid,
  getProjectBySlug,
  listBuildsForEvaluation,
  listEvalBindings,
  upsertJobset,
  upsertProject,
} from "../../db/repository.ts";
import type { LogStreamHub, LogStreamUpgradeHandler } from "../../do/log-stream.ts";
import { splitLogChunkLines } from "../../do/log-stream.ts";
import { readBoundedJsonBody } from "../../http/body.ts";
import type {
  AttemptStatus,
  BuildStatus,
  EvalBinding,
  Evaluation,
  FailureKind,
  Project,
  SpindleDeclareRepo,
  SpindleNotifyEvent,
} from "../../../shared/protocol.ts";
import {
  parseGitHubActionsJobDrvPath,
  type HydratedGitHubActionsJob,
} from "../github-actions-logs.ts";
import {
  spindleAddSecretSchema,
  spindleApprovePipelineSchema,
  spindleCancelPipelineSchema,
  spindleDeclareRepoSchema,
  spindleNotifyEventSchema,
  spindleRemoveSecretSchema,
  spindleRetryPipelineSchema,
  spindleTriggerPipelineSchema,
} from "../../../shared/protocol.ts";
import type { DidKeyResolver } from "./auth.ts";
import {
  createDidResolver,
  extractWebSocketSubprotocolAuth,
  isCallerAuthorizedForRepo,
  isDidAllowedByAdmission,
  normalizeKnotDid,
  validateKnotHostOrDid,
  verifySpindleServiceAuth,
} from "./auth.ts";
import {
  fetchKnotBranchHeadCommit,
  isHex40,
  parseRepoIdentifier,
  resolveRepoFromManifest,
  type ParsedRepoIdentifier,
} from "./manifest.ts";
import {
  assignWorkflowsAndSteps,
  buildLogBackfillCborFrames,
  buildPipelineChannelKey,
  buildTangledProjectSlug,
  buildWorkflowDefinitionView,
  filterWorkflowBuilds,
  isTerminalEvaluationStatus,
  mapEvaluationToPipelineSummary,
  mapEvaluationToPipelineView,
  maxBackfillLines,
  parseSlugToRepo,
  sanitizeWorkflowId,
  spindleCollapsedBuildThreshold,
  spindleTriggerManual,
  spindleTriggerPullRequest,
  spindleTriggerPush,
  spindleVirtualWorkflowName,
  spindleVirtualWorkflowPath,
  zeroCommitSha,
  type SpindleWorkflowStatus,
  type SpindleWorkflowView,
  type WorkflowBuildAttemptItem,
  type WorkflowBuildItem,
  type WorkflowBuildOutputItem,
} from "./mapping.ts";

export interface SpindleRepoRegistration {
  did: string;
  name: string;
  knot: string;
  knotDid?: string;
  ownerDid?: string;
  repoAdmitted?: boolean;
  defaultBranch?: string;
  collaborators?: string[];
  project?: Project;
}

export interface SpindleIdentity {
  hostname: string;
  did: string;
  publicKeyMultibase: string;
  publicKeyJwk?: JsonWebKey;
}

export interface SpindleDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  logStreamHub?: LogStreamHub;
  logStreamUpgrade?: LogStreamUpgradeHandler;
  resolveDidKeys?: DidKeyResolver;
  fetchImpl?: typeof fetch;
  identity?: SpindleIdentity;
  adminDids?: readonly string[];
  scheduleBackground?: (promise: Promise<unknown>) => void;
  getRepo?: (repoDid: string, repoName: string) => Promise<SpindleRepoRegistration | null>;
  onRepoDeclared?: (params: {
    declaration: SpindleDeclareRepo;
    project: Project;
    callerDid: string;
  }) => Promise<void>;
  onPipelineRequested?: (params: {
    evaluation: Evaluation;
    created: boolean;
    project: Project;
    event?: SpindleNotifyEvent;
    repo: { did: string; name: string; knot?: string };
    callerDid: string;
  }) => Promise<void>;
  onCatchupSync?: () => Promise<void>;
  onCatchupError?: (error: unknown) => void;
  hydrateGitHubJob?: (params: {
    evaluationId: string;
    project: Project;
    bindings: readonly EvalBinding[];
    build: WorkflowBuildItem;
  }) => Promise<HydratedGitHubActionsJob | null>;
  onRetry?: (params: {
    originalEvaluation: Evaluation;
    project: Project;
    jobId?: string;
    workflows?: readonly string[];
    callerDid: string;
  }) => Promise<{ evaluation: Evaluation; created: boolean }>;
  onCancel?: (params: {
    evaluation: Evaluation;
    project: Project;
    cancelledBuildIds: string[];
    activeAttempts?: Array<{ buildId: string; providerId: string; externalRunId: string }>;
    reason?: string;
    callerDid: string;
  }) => Promise<void>;
  onApprove?: (params: {
    evaluation: Evaluation;
    project: Project;
    approved: boolean;
    comment?: string;
    callerDid: string;
  }) => Promise<void>;
  nowSec?: () => number;
}

interface EvaluationLookupRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  status: Evaluation["status"];
  trust_tier: Evaluation["trustTier"];
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
}

interface ProjectLookupRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  forge: Project["forge"];
  repo_url: string;
  default_branch: string;
  visibility: Project["visibility"];
  enabled: number;
  knot_did: string | null;
  repo_did: string | null;
  default_branch_confirmed: number;
  created_at: number;
  updated_at: number;
}

interface WorkflowBuildRow {
  id: string;
  evaluation_id: string;
  attr_path: string;
  system: string;
  status: BuildStatus;
  created_at: number;
  finished_at: number | null;
  drv_path?: string;
  nix_name?: string;
  is_cached?: number;
  failure_summary?: string | null;
}

interface BuildOutputLookupRow {
  build_id: string;
  name: string;
  out_path: string;
}

interface BuildAttemptLookupRow {
  id: string;
  build_id: string;
  attempt_no: number;
  provider_id: string | null;
  runner_name: string | null;
  status: AttemptStatus;
  failure_kind: FailureKind | null;
  failure_message: string | null;
  exit_code: number | null;
  started_at: number;
  finished_at: number | null;
}

interface LogChunkJoinRow {
  id: number;
  build_id: string;
  attempt_id: string | null;
  stream: "stdout" | "stderr" | "system";
  encoding: string;
  payload: Uint8Array | ArrayBuffer;
  byte_length: number;
  created_at: number;
}

interface EvalBindingQueryRow {
  id: string;
  evaluation_id: string;
  platform: "github" | "tangled";
  repo_full_name: string | null;
  installation_id: string | null;
  check_suite_id: string | null;
  workflow_run_id: string | null;
  pr_number: number | null;
  repo_did: string | null;
  repo_name: string | null;
  pipeline_id: string | null;
  pull_rkey: string | null;
  external_ref: string | null;
  created_at: number;
}

interface SecretMetadataRow {
  secret_key: string;
  created_by: string;
  created_at: number;
}

// Explicitly omit flake_lock so list and detail queries never materialize large lock blobs
const evaluationSelectColumns =
  "e.id, e.project_id, e.jobset_id, e.commit_sha, e.run_seq, e.git_ref, e.flake_ref, e.status, e.trust_tier, e.eval_error, e.started_at, e.finished_at, e.created_at";

const maxSpindleJsonBytes = 256 * 1024;
const maxVisibilityScanPages = 5;
const maxOwnerCacheEntries = 512;
const maxSecretsPerRepo = 100;

const defaultQueryLimit = 30;
const maxQueryLimit = 250;
const maxCommitsFilter = 50;
const maxWorkflowFilters = 25;
const maxInClauseParams = 80;
const maxOutputsPerBatch = 320;
const maxAttemptsPerBatch = 320;
const maxConcurrentJobHydrations = 4;
const logChunkPageSize = 32;
const maxTotalBackfillChunks = 500;
const maxTotalBackfillBytes = 2 * 1024 * 1024;

const spindleCorsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
};

function createCorsMiddleware() {
  return async (
    c: {
      req: { method: string };
      res: Response;
      header: (name: string, value: string) => void;
    },
    next: () => Promise<void>,
  ): Promise<Response | void> => {
    if (c.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: spindleCorsHeaders });
    }
    await next();
    // WebSocket 101 upgrades have immutable headers in workerd
    if (c.res.status === 101) {
      return;
    }
    for (const [headerName, headerValue] of Object.entries(spindleCorsHeaders)) {
      c.header(headerName, headerValue);
    }
  };
}

function mapChunkRow(row: LogChunkJoinRow): LogChunkRecord {
  return {
    id: row.id,
    buildId: row.build_id,
    attemptId: row.attempt_id,
    stream: row.stream,
    encoding: row.encoding,
    payload: row.payload instanceof Uint8Array ? row.payload : new Uint8Array(row.payload),
    byteLength: row.byte_length,
    createdAt: row.created_at,
  };
}

function mapWorkflowBuildRow(row: WorkflowBuildRow): WorkflowBuildItem {
  return {
    id: row.id,
    attrPath: row.attr_path,
    system: row.system,
    status: row.status,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    ...(row.drv_path !== undefined ? { drvPath: row.drv_path } : {}),
    ...(row.nix_name !== undefined ? { nixName: row.nix_name } : {}),
    ...(row.is_cached !== undefined ? { isCached: row.is_cached === 1 } : {}),
    ...(row.failure_summary !== undefined ? { error: row.failure_summary } : {}),
  };
}

async function listBuildOutputsBatch(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, WorkflowBuildOutputItem[]>> {
  const result = new Map<string, WorkflowBuildOutputItem[]>();
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batchIds = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<BuildOutputLookupRow>(
      `SELECT build_id, name, out_path
       FROM build_outputs
       WHERE build_id IN (${placeholders})
       ORDER BY build_id ASC, name ASC
       LIMIT ?`,
      [...batchIds, maxOutputsPerBatch],
    );
    for (const row of rows) {
      const group = result.get(row.build_id) ?? [];
      group.push({ name: row.name, outPath: row.out_path });
      result.set(row.build_id, group);
    }
  }
  return result;
}

async function listBuildAttemptsBatch(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, WorkflowBuildAttemptItem[]>> {
  const result = new Map<string, WorkflowBuildAttemptItem[]>();
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batchIds = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<BuildAttemptLookupRow>(
      `SELECT id, build_id, attempt_no, provider_id, runner_name, status, failure_kind,
              SUBSTR(failure_message, 1, 512) AS failure_message, exit_code, started_at, finished_at
       FROM attempts
       WHERE build_id IN (${placeholders})
       ORDER BY build_id ASC, attempt_no ASC
       LIMIT ?`,
      [...batchIds, maxAttemptsPerBatch],
    );
    for (const row of rows) {
      const group = result.get(row.build_id) ?? [];
      group.push({
        id: row.id,
        attemptNo: row.attempt_no,
        providerId: row.provider_id,
        runnerName: row.runner_name,
        status: row.status,
        failureKind: row.failure_kind,
        failureMessage: row.failure_message,
        exitCode: row.exit_code,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
      });
      result.set(row.build_id, group);
    }
  }
  return result;
}

async function listLatestFailureSummaryBatch(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batchIds = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<{ build_id: string; failure_summary: string }>(
      `SELECT build_id, failure_summary
       FROM (
         SELECT a.build_id,
                COALESCE(SUBSTR(a.failure_message, 1, 512), a.failure_kind) AS failure_summary,
                ROW_NUMBER() OVER (PARTITION BY a.build_id ORDER BY a.attempt_no DESC) AS rn
         FROM attempts a
         WHERE a.build_id IN (${placeholders})
           AND (a.failure_message IS NOT NULL OR a.failure_kind IS NOT NULL)
       )
       WHERE rn = 1`,
      batchIds,
    );
    for (const row of rows) {
      if (row.failure_summary) {
        result.set(row.build_id, row.failure_summary);
      }
    }
  }
  return result;
}

async function listEvalBindingsBatch(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, EvalBinding[]>> {
  const result = new Map<string, EvalBinding[]>();
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batchIds = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<EvalBindingQueryRow>(
      `SELECT * FROM eval_bindings WHERE evaluation_id IN (${placeholders}) ORDER BY created_at ASC`,
      batchIds,
    );
    for (const row of rows) {
      const binding: EvalBinding =
        row.platform === "github"
          ? {
              id: row.id,
              evaluationId: row.evaluation_id,
              platform: "github",
              repoFullName: row.repo_full_name,
              installationId: row.installation_id,
              checkSuiteId: row.check_suite_id,
              workflowRunId: row.workflow_run_id,
              prNumber: row.pr_number,
              externalRef: row.external_ref,
              createdAt: row.created_at,
            }
          : {
              id: row.id,
              evaluationId: row.evaluation_id,
              platform: "tangled",
              repoDid: row.repo_did,
              repoName: row.repo_name,
              pipelineId: row.pipeline_id,
              pullRkey: row.pull_rkey,
              externalRef: row.external_ref,
              createdAt: row.created_at,
            };
      const existing = result.get(row.evaluation_id) ?? [];
      existing.push(binding);
      result.set(row.evaluation_id, existing);
    }
  }
  return result;
}

interface CollapsedSystemBuildRow {
  evaluation_id: string;
  system: string;
  min_created_at: number;
  max_finished_at: number | null;
  unfinished_count: number;
  max_priority: number;
  failed_attr_path: string | null;
}

function workflowStatusFromSqlPriority(priority: number): SpindleWorkflowStatus {
  switch (priority) {
    case 7:
      return "running";
    case 6:
      return "pending";
    case 5:
      return "blocked";
    case 4:
      return "failed";
    case 2:
      return "cancelled";
    default:
      return "success";
  }
}

async function listWorkflowViewsBatch(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, SpindleWorkflowView[]>> {
  const result = new Map<string, SpindleWorkflowView[]>();
  const smallEvalIds: string[] = [];
  const largeEvalIds: string[] = [];

  // Count builds per evaluation first so large (>15) evaluations aggregate in SQL instead of transferring all rows
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batchIds = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const counts = await db.all<{ evaluation_id: string; cnt: number }>(
      `SELECT evaluation_id, COUNT(*) AS cnt
       FROM builds
       WHERE evaluation_id IN (${placeholders})
       GROUP BY evaluation_id`,
      batchIds,
    );
    for (const row of counts) {
      const count = Number(row.cnt);
      if (count > spindleCollapsedBuildThreshold) {
        largeEvalIds.push(row.evaluation_id);
      } else if (count > 0) {
        smallEvalIds.push(row.evaluation_id);
      }
    }
  }

  for (let offset = 0; offset < smallEvalIds.length; offset += maxInClauseParams) {
    const batchIds = smallEvalIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<WorkflowBuildRow>(
      `SELECT b.id, b.evaluation_id, b.attr_path, b.system, b.status, b.created_at, b.finished_at,
              b.drv_path, b.nix_name, b.is_cached,
              CASE WHEN b.status IN ('failed_build', 'aborted_infra', 'dependency_failed') THEN (
                SELECT COALESCE(SUBSTR(a.failure_message, 1, 512), a.failure_kind)
                FROM attempts a
                WHERE a.build_id = b.id
                  AND (a.failure_message IS NOT NULL OR a.failure_kind IS NOT NULL)
                ORDER BY a.attempt_no DESC
                LIMIT 1
              ) END AS failure_summary
       FROM builds b
       WHERE b.evaluation_id IN (${placeholders})
       ORDER BY b.attr_path ASC, b.system ASC, b.id ASC`,
      batchIds,
    );
    const buildsByEval = new Map<string, WorkflowBuildItem[]>();
    for (const row of rows) {
      const existing = buildsByEval.get(row.evaluation_id) ?? [];
      existing.push(mapWorkflowBuildRow(row));
      buildsByEval.set(row.evaluation_id, existing);
    }
    for (const [evalId, builds] of buildsByEval) {
      result.set(evalId, assignWorkflowsAndSteps(builds).workflows);
    }
  }

  for (let offset = 0; offset < largeEvalIds.length; offset += maxInClauseParams) {
    const batchIds = largeEvalIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<CollapsedSystemBuildRow>(
      `SELECT evaluation_id, system,
              MIN(created_at) AS min_created_at,
              MAX(finished_at) AS max_finished_at,
              SUM(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END) AS unfinished_count,
              MIN(CASE WHEN status IN ('failed_build', 'aborted_infra', 'dependency_failed') THEN attr_path END) AS failed_attr_path,
              MAX(CASE status
                WHEN 'running' THEN 7
                WHEN 'queued' THEN 6
                WHEN 'blocked' THEN 5
                WHEN 'failed_build' THEN 4
                WHEN 'aborted_infra' THEN 4
                WHEN 'dependency_failed' THEN 4
                WHEN 'cancelled' THEN 2
                ELSE 1
              END) AS max_priority
       FROM builds
       WHERE evaluation_id IN (${placeholders})
       GROUP BY evaluation_id, system
       ORDER BY evaluation_id ASC, system ASC`,
      batchIds,
    );
    for (const row of rows) {
      const status = workflowStatusFromSqlPriority(Number(row.max_priority));
      const existing = result.get(row.evaluation_id) ?? [];
      existing.push({
        id: sanitizeWorkflowId(row.system),
        status,
        startedAt: new Date(row.min_created_at).toISOString(),
        ...(Number(row.unfinished_count) === 0 && row.max_finished_at !== null
          ? { finishedAt: new Date(row.max_finished_at).toISOString() }
          : {}),
        ...(status === "failed" && row.failed_attr_path
          ? { error: `Failed build: ${row.failed_attr_path}` }
          : {}),
      });
      result.set(row.evaluation_id, existing);
    }
  }
  return result;
}

async function loadActiveCancellationTargets(
  db: SqlDatabase,
  evaluationId: string,
): Promise<{
  cancelledBuildIds: string[];
  activeAttempts: Array<{ buildId: string; providerId: string; externalRunId: string }>;
}> {
  const [buildRows, attemptRows] = await Promise.all([
    db.all<{ id: string }>(
      "SELECT id FROM builds WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running')",
      [evaluationId],
    ),
    db.all<{ build_id: string; provider_id: string; external_run_id: string }>(
      `SELECT a.build_id, a.provider_id, a.external_run_id
       FROM attempts a
       JOIN builds b ON b.id = a.build_id
       WHERE b.evaluation_id = ?
         AND b.status IN ('blocked', 'queued', 'running')
         AND a.status IN ('dispatched', 'running')
         AND a.provider_id IS NOT NULL
         AND a.external_run_id IS NOT NULL
       ORDER BY a.attempt_no DESC`,
      [evaluationId],
    ),
  ]);
  const seenBuilds = new Set<string>();
  const activeAttempts: Array<{ buildId: string; providerId: string; externalRunId: string }> = [];
  for (const row of attemptRows) {
    if (seenBuilds.has(row.build_id)) {
      continue;
    }
    seenBuilds.add(row.build_id);
    activeAttempts.push({
      buildId: row.build_id,
      providerId: row.provider_id,
      externalRunId: row.external_run_id,
    });
  }
  return {
    cancelledBuildIds: buildRows.map((row) => row.id),
    activeAttempts,
  };
}

async function cancelActivePipelineRecords(
  db: SqlDatabase,
  evaluationId: string,
  now: number,
): Promise<void> {
  await db.batch([
    {
      sql: "UPDATE evaluations SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status IN ('pending', 'running')",
      params: [now, evaluationId],
    },
    {
      sql: "UPDATE attempts SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE status IN ('dispatched', 'running') AND build_id IN (SELECT id FROM builds WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running'))",
      params: [now, evaluationId],
    },
    {
      sql: "UPDATE builds SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running')",
      params: [now, now, evaluationId],
    },
  ]);
}

function mapEvaluationRow(row: EvaluationLookupRow): Evaluation {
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

function mapProjectRow(row: ProjectLookupRow): Project {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    description: row.description,
    forge: row.forge,
    repoUrl: row.repo_url,
    defaultBranch: row.default_branch,
    visibility: row.visibility,
    enabled: row.enabled === 1,
    knotDid: row.knot_did,
    repoDid: row.repo_did,
    defaultBranchConfirmed: row.default_branch_confirmed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function extractKnotFromRepoUrl(repoUrl: string): string | null {
  try {
    return new URL(repoUrl).host;
  } catch {
    return null;
  }
}

function deriveKnotRepoUrl(knot: string, repoDid: string, repoName: string): string {
  if (knot.startsWith("https://") || knot.startsWith("http://")) {
    const trimmed = knot.endsWith("/") ? knot.slice(0, -1) : knot;
    return `${trimmed}/${repoDid}/${repoName}`;
  }
  const host = knot.startsWith("did:web:") ? knot.slice("did:web:".length) : knot;
  return `https://${host}/${repoDid}/${repoName}`;
}

function encodePipelineCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

function decodePipelineCursor(raw: string): { createdAt: number; id: string } | null {
  const colonIndex = raw.indexOf(":");
  if (colonIndex <= 0 || colonIndex === raw.length - 1) {
    return null;
  }
  const timestamp = Number(raw.slice(0, colonIndex));
  const id = raw.slice(colonIndex + 1);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || id.length === 0) {
    return null;
  }
  return { createdAt: timestamp, id };
}

function collectMultiParam(single: string | undefined, repeated: string[] | undefined): string[] {
  const values: string[] = [];
  const source = repeated && repeated.length > 0 ? repeated : single ? [single] : [];
  for (const item of source) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        values.push(trimmed);
      }
    }
  }
  return values;
}

function buildTriggerSqlCondition(triggers: readonly string[]): string | null {
  if (triggers.length === 0) {
    return null;
  }
  const pullCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.pull_rkey IS NOT NULL OR b.pr_number IS NOT NULL OR b.external_ref LIKE 'pull_request:%'))";
  const manualCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.external_ref = 'manual' OR b.external_ref LIKE 'manual:%'))";
  const tagCond = "(e.git_ref IS NOT NULL AND e.git_ref LIKE 'refs/tags/%')";
  const pushCond = `(NOT ${pullCond} AND NOT ${manualCond} AND NOT ${tagCond})`;
  const parts: string[] = [];
  for (const trigger of triggers) {
    if (trigger === "pull_request" || trigger === spindleTriggerPullRequest) {
      parts.push(pullCond);
    } else if (
      trigger === "manual" ||
      trigger === "workflow_dispatch" ||
      trigger === spindleTriggerManual
    ) {
      parts.push(manualCond);
    } else if (trigger === "tag") {
      parts.push(tagCond);
    } else if (trigger === "push" || trigger === spindleTriggerPush) {
      parts.push(pushCond);
    }
  }
  // An unrecognized trigger filter matches no pipelines
  return parts.length > 0 ? `(${parts.join(" OR ")})` : "0 = 1";
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readNestedString(
  record: Record<string, unknown>,
  parentKey: string,
  childKey: string,
): string | undefined {
  const parent = record[parentKey];
  if (typeof parent !== "object" || parent === null || Array.isArray(parent)) {
    return undefined;
  }
  return readOptionalString(parent as Record<string, unknown>, childKey);
}

function repoMatchesProject(parsed: ParsedRepoIdentifier, project: Project): boolean {
  if (parsed.kind === "bare") {
    if (project.repoDid === parsed.did) {
      return true;
    }
    return project.forge === "tangled" && parseSlugToRepo(project.slug).did === parsed.did;
  }
  if (project.slug === buildTangledProjectSlug(parsed.did, parsed.name)) {
    return true;
  }
  return project.repoDid === parsed.did && parseSlugToRepo(project.slug).name === parsed.name;
}

async function resolveSpindleIdentity(
  config: LoadedConfig,
  explicit?: SpindleIdentity,
): Promise<SpindleIdentity | null> {
  if (explicit) {
    return explicit;
  }
  const hostname = config.spindle.hostname;
  const rawPrivateKey = config.spindle.privateKeyJwk;
  if (!hostname || !rawPrivateKey) {
    return null;
  }
  const privateJwk = JSON.parse(rawPrivateKey) as JsonWebKey;
  const publicJwk: JsonWebKey = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  };
  await importEs256PrivateKey(privateJwk);
  const identity = await exportP256PublicKeyIdentity(publicJwk);
  return {
    hostname,
    did: config.spindle.did ?? `did:web:${hostname}`,
    publicKeyMultibase: identity.publicKeyMultibase,
    publicKeyJwk: identity.jwk,
  };
}

async function findEvaluationWithProject(
  db: SqlDatabase,
  pipelineId: string,
): Promise<{ evaluation: Evaluation; project: Project } | null> {
  const evalRow = await db.first<EvaluationLookupRow>(
    `SELECT ${evaluationSelectColumns} FROM evaluations e WHERE e.id = ?`,
    [pipelineId],
  );
  if (!evalRow) {
    return null;
  }
  const projectRow = await db.first<ProjectLookupRow>("SELECT * FROM projects WHERE id = ?", [
    evalRow.project_id,
  ]);
  if (!projectRow) {
    return null;
  }
  return { evaluation: mapEvaluationRow(evalRow), project: mapProjectRow(projectRow) };
}

function hasMixedKeys(
  rawValue: unknown,
  tangledKeys: readonly string[],
  legacyKeys: readonly string[],
): boolean {
  if (typeof rawValue !== "object" || rawValue === null || Array.isArray(rawValue)) {
    return false;
  }
  const record = rawValue as Record<string, unknown>;
  const hasTangled = tangledKeys.some((key) => record[key] !== undefined);
  const hasLegacy = legacyKeys.some((key) => record[key] !== undefined);
  return hasTangled && hasLegacy;
}

async function parseJsonBody<T>(
  request: Request,
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  mixedCheck?: { tangledKeys: readonly string[]; legacyKeys: readonly string[] },
): Promise<
  { ok: true; data: T } | { ok: false; status: 400 | 413; error: string; message: string }
> {
  const bodyResult = await readBoundedJsonBody(request, maxSpindleJsonBytes);
  if (!bodyResult.ok) {
    return {
      ok: false,
      status: bodyResult.status,
      error: bodyResult.status === 413 ? "PayloadTooLarge" : "InvalidJson",
      message: bodyResult.error,
    };
  }
  if (mixedCheck && hasMixedKeys(bodyResult.value, mixedCheck.tangledKeys, mixedCheck.legacyKeys)) {
    return {
      ok: false,
      status: 400,
      error: "InvalidRequest",
      message: "Request must not mix Tangled 1.20+ and legacy payload fields",
    };
  }
  const parsed = v.safeParse(schema, bodyResult.value);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: "InvalidRequest",
      message: parsed.issues[0]?.message ?? "Request validation failed",
    };
  }
  return { ok: true, data: parsed.output };
}

interface ResolvedRepo {
  repoDid: string;
  ownerDid: string | undefined;
  name: string;
  knot: string | undefined;
  knotDid: string | null;
  repoAdmitted: boolean;
  defaultBranch: string;
  collaborators?: string[];
  project?: Project;
}

export function createSpindleRoutes(deps: SpindleDeps): Hono {
  const app = new Hono();
  const resolveDidKeys =
    deps.resolveDidKeys ??
    createDidResolver({
      plcDirectoryUrl: deps.config.spindle.plcDirectoryUrl,
      fetchImpl: deps.fetchImpl,
    });
  const declaredRepos = new Map<string, SpindleRepoRegistration>();
  const ownerDidByRepoDid = new Map<string, string>();
  let cachedIdentity: Promise<SpindleIdentity | null> | null = null;

  const rememberOwnerDid = (repoDid: string, ownerDid: string) => {
    if (ownerDidByRepoDid.size >= maxOwnerCacheEntries) {
      const oldestKey = ownerDidByRepoDid.keys().next().value;
      if (oldestKey !== undefined) {
        ownerDidByRepoDid.delete(oldestKey);
      }
    }
    ownerDidByRepoDid.set(repoDid, ownerDid);
  };

  const getIdentity = (): Promise<SpindleIdentity | null> => {
    if (!cachedIdentity) {
      cachedIdentity = resolveSpindleIdentity(deps.config, deps.identity);
    }
    return cachedIdentity;
  };

  const getExpectedAudience = (): string | null => {
    if (deps.identity) {
      return deps.identity.did;
    }
    if (deps.config.spindle.did) {
      return deps.config.spindle.did;
    }
    if (deps.config.spindle.hostname) {
      return `did:web:${deps.config.spindle.hostname}`;
    }
    return null;
  };

  const getSpindleHostname = (): string | null =>
    deps.identity?.hostname ?? deps.config.spindle.hostname ?? null;

  const corsMiddleware = createCorsMiddleware();
  app.use("/.well-known/did.json", corsMiddleware);
  app.use("/_health", corsMiddleware);
  app.use("/xrpc/*", corsMiddleware);

  const resolveQualifiedRepo = async (
    repoDid: string,
    repoName: string,
  ): Promise<ResolvedRepo | null> => {
    const slug = buildTangledProjectSlug(repoDid, repoName);
    if (deps.getRepo) {
      const provided = await deps.getRepo(repoDid, repoName);
      if (provided) {
        return {
          repoDid: provided.did,
          ownerDid: provided.ownerDid ?? provided.did,
          name: provided.name,
          knot: provided.knot,
          knotDid: provided.knotDid ?? normalizeKnotDid(provided.knot),
          repoAdmitted: provided.repoAdmitted ?? false,
          defaultBranch: provided.defaultBranch ?? "main",
          collaborators: provided.collaborators,
          project: provided.project,
        };
      }
    }
    const cached = declaredRepos.get(slug);
    if (cached) {
      return {
        repoDid: cached.did,
        ownerDid: cached.ownerDid ?? cached.did,
        name: cached.name,
        knot: cached.knot,
        knotDid: cached.knotDid ?? normalizeKnotDid(cached.knot),
        repoAdmitted: cached.repoAdmitted ?? false,
        defaultBranch: cached.defaultBranch ?? "main",
        collaborators: cached.collaborators,
        project: cached.project,
      };
    }
    const project = await getProjectBySlug(deps.db, slug);
    if (!project) {
      return null;
    }
    const knot = extractKnotFromRepoUrl(project.repoUrl) ?? undefined;
    const knotDid = project.knotDid ?? (knot ? normalizeKnotDid(knot) : null);
    return {
      repoDid: project.repoDid ?? repoDid,
      ownerDid: ownerDidByRepoDid.get(project.repoDid ?? repoDid) ?? repoDid,
      name: repoName,
      knot: project.knotDid ?? knot,
      knotDid,
      repoAdmitted: true,
      defaultBranch: project.defaultBranch,
      project,
    };
  };

  const resolveBareRepoDid = async (repoDid: string): Promise<ResolvedRepo | null> => {
    const existing = await getProjectByRepoDid(deps.db, repoDid);
    if (existing) {
      const parsedSlug = parseSlugToRepo(existing.slug);
      const ownerDid =
        ownerDidByRepoDid.get(repoDid) ??
        (existing.forge === "tangled" ? parsedSlug.did : undefined);
      const knotFromUrl =
        existing.forge === "tangled" ? extractKnotFromRepoUrl(existing.repoUrl) : null;
      const knot = existing.knotDid ?? knotFromUrl ?? undefined;
      const knotDid = existing.knotDid ?? (knotFromUrl ? normalizeKnotDid(knotFromUrl) : null);
      return {
        repoDid,
        ownerDid,
        name: parsedSlug.name,
        knot,
        knotDid,
        repoAdmitted: true,
        defaultBranch: existing.defaultBranch,
        project: existing,
      };
    }
    const manifestResolved = await resolveRepoFromManifest({
      db: deps.db,
      config: deps.config,
      repoDid,
      spindleDid: getExpectedAudience(),
      spindleHostname: getSpindleHostname(),
      adminDids: deps.adminDids,
      fetchImpl: deps.fetchImpl,
    });
    if (!manifestResolved) {
      return null;
    }
    rememberOwnerDid(manifestResolved.repoDid, manifestResolved.ownerDid);
    return {
      repoDid: manifestResolved.repoDid,
      ownerDid: manifestResolved.ownerDid,
      name: manifestResolved.repoName,
      knot: manifestResolved.knotHost ?? undefined,
      knotDid: manifestResolved.knotDid,
      repoAdmitted: true,
      defaultBranch: manifestResolved.project.defaultBranch,
      project: manifestResolved.project,
    };
  };

  const resolveRepoByParam = async (rawRepo: string): Promise<ResolvedRepo | null> => {
    const parsed = parseRepoIdentifier(rawRepo);
    if (!parsed) {
      return null;
    }
    if (parsed.kind === "qualified") {
      return resolveQualifiedRepo(parsed.did, parsed.name);
    }
    return resolveBareRepoDid(parsed.did);
  };

  const resolveRepoForProject = async (project: Project): Promise<ResolvedRepo> => {
    const parsedSlug = parseSlugToRepo(project.slug);
    if (project.forge === "tangled") {
      const resolved = await resolveQualifiedRepo(parsedSlug.did, parsedSlug.name);
      if (resolved) {
        return {
          ...resolved,
          repoDid: project.repoDid ?? resolved.repoDid,
          project: resolved.project ?? project,
        };
      }
    }
    const repoDid = project.repoDid ?? parsedSlug.did;
    const knotFromUrl =
      project.forge === "tangled" ? extractKnotFromRepoUrl(project.repoUrl) : null;
    return {
      repoDid,
      ownerDid:
        ownerDidByRepoDid.get(repoDid) ??
        (project.forge === "tangled" ? parsedSlug.did : undefined),
      name: parsedSlug.name,
      knot: project.knotDid ?? knotFromUrl ?? undefined,
      knotDid: project.knotDid ?? (knotFromUrl ? normalizeKnotDid(knotFromUrl) : null),
      repoAdmitted: true,
      defaultBranch: project.defaultBranch,
      project,
    };
  };

  const authenticate = async (
    authorizationHeader: string | undefined,
    expectedLxm: string,
    explicitToken?: string,
  ) => {
    const audience = getExpectedAudience();
    if (!audience) {
      return {
        ok: false as const,
        status: 503 as const,
        error: "SpindleNotConfigured",
        message: "Spindle DID identity is not configured",
      };
    }
    return verifySpindleServiceAuth({
      authorizationHeader,
      token: explicitToken,
      expectedAudience: audience,
      expectedLxm,
      resolveDidKeys,
      nowSec: deps.nowSec?.(),
    });
  };

  const ensureProjectAndJobset = async (
    repo: ResolvedRepo,
    jobsetName: string,
    branch: string | null,
  ): Promise<{ project: Project; jobsetId: string }> => {
    const slug = buildTangledProjectSlug(repo.ownerDid ?? repo.repoDid, repo.name);
    const repoUrl = repo.knot
      ? deriveKnotRepoUrl(repo.knot, repo.repoDid, repo.name)
      : `https://tangled.org/${repo.repoDid}/${repo.name}`;
    const project =
      repo.project ??
      (await getProjectBySlug(deps.db, slug)) ??
      (await upsertProject(deps.db, {
        slug,
        displayName: repo.name,
        forge: "tangled",
        repoUrl,
        defaultBranch: repo.defaultBranch,
        knotDid: repo.knotDid,
      }));
    const jobset = await upsertJobset(deps.db, {
      projectId: project.id,
      name: jobsetName,
      branch: branch ?? project.defaultBranch,
    });
    return { project, jobsetId: jobset.id };
  };

  const authorizePrivateProjectRead = async (params: {
    project: Project;
    authorizationHeader: string | undefined;
    subprotocolToken?: string | undefined;
    lxm: string;
    authenticatedDid?: string;
  }): Promise<
    { ok: true } | { ok: false; status: 401 | 403 | 404 | 503; error: string; message: string }
  > => {
    if (params.project.visibility !== "private") {
      return { ok: true };
    }
    let callerDid = params.authenticatedDid;
    if (!callerDid) {
      if (!params.authorizationHeader && !params.subprotocolToken) {
        return {
          ok: false,
          status: 404,
          error: "RepoNotFound",
          message: "Repository not found",
        };
      }
      const auth = await authenticate(
        params.authorizationHeader,
        params.lxm,
        params.subprotocolToken,
      );
      if (!auth.ok) {
        return auth;
      }
      callerDid = auth.did;
    }
    const repo = await resolveRepoForProject(params.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden",
        message: "Caller is not authorized to read this private repository",
      };
    }
    return { ok: true };
  };

  app.get("/.well-known/did.json", async (c) => {
    const identity = await getIdentity();
    if (!identity) {
      return c.json(
        { error: "SpindleNotConfigured", message: "Spindle DID identity is not configured" },
        404,
      );
    }
    return c.json(
      buildDidWebDocument({
        hostname: identity.hostname,
        publicKeyMultibase: identity.publicKeyMultibase,
        publicKeyJwk: identity.publicKeyJwk,
        serviceEndpoint: deps.config.publicBaseUrl,
      }),
    );
  });

  const healthHandler = (c: { json: (data: unknown) => Response }) =>
    c.json({
      status: "ok",
      service: "unici-spindle",
      did: getExpectedAudience(),
    });

  app.get("/_health", healthHandler);
  app.get("/xrpc/_health", healthHandler);

  app.post("/xrpc/org.tangled.event.notifyEvent", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.event.notifyEvent");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleNotifyEventSchema, {
      tangledKeys: ["event"],
      legacyKeys: ["kind", "did"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;

    if ("event" in payload) {
      if (!parseRepoIdentifier(payload.repo)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
      }
      const repo = await resolveRepoByParam(payload.repo);
      if (!repo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      const eventObj = payload.event as Record<string, unknown>;
      const eventType = payload.event.$type;
      let commitSha: string | undefined;
      let gitRef: string | null = readOptionalString(eventObj, "ref") ?? null;
      let pullRkey: string | null = null;
      let trustTier: Evaluation["trustTier"] = "trusted_only";
      let externalRef: string;

      if (eventType === spindleTriggerManual) {
        const allowed = isCallerAuthorizedForRepo({
          callerDid: auth.did,
          repoDid: repo.repoDid,
          ownerDid: repo.ownerDid,
          repoAdmitted: repo.repoAdmitted,
          collaborators: repo.collaborators,
          adminDids: deps.adminDids,
          admission: deps.config.spindle.admission,
          allowedDids: deps.config.spindle.allowedDids,
        });
        if (!allowed) {
          return c.json(
            { error: "Forbidden", message: "Caller is not authorized for this repository" },
            403,
          );
        }
        commitSha =
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head");
        if (!commitSha && repo.knot) {
          commitSha =
            (await fetchKnotBranchHeadCommit({
              knot: repo.knot,
              repoDid: repo.repoDid,
              preferredBranch: gitRef ?? repo.defaultBranch,
              fetchImpl: deps.fetchImpl,
            })) ?? undefined;
        }
        commitSha = commitSha ?? gitRef ?? repo.defaultBranch;
        externalRef = `manual:${auth.did}`;
      } else if (eventType === spindleTriggerPush) {
        if (!repo.knotDid || auth.did !== repo.knotDid) {
          return c.json(
            {
              error: "Forbidden",
              message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
            },
            403,
          );
        }
        commitSha =
          readOptionalString(eventObj, "newSha") ??
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head") ??
          readOptionalString(eventObj, "rkey");
        externalRef = `push:${readOptionalString(eventObj, "rkey") ?? commitSha ?? "head"}`;
      } else {
        if (!repo.knotDid || auth.did !== repo.knotDid) {
          return c.json(
            {
              error: "Forbidden",
              message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
            },
            403,
          );
        }
        trustTier = "ephemeral_sandboxed";
        commitSha =
          readNestedString(eventObj, "source", "sha") ??
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head") ??
          readOptionalString(eventObj, "rkey");
        gitRef = gitRef ?? readNestedString(eventObj, "target", "branch") ?? null;
        pullRkey =
          readOptionalString(eventObj, "pullRkey") ?? readOptionalString(eventObj, "rkey") ?? null;
        externalRef = `pull_request:${pullRkey ?? commitSha ?? "pr"}`;
      }
      if (!commitSha) {
        return c.json(
          { error: "InvalidRequest", message: "Event must include a commit identifier" },
          400,
        );
      }

      const { project, jobsetId } = await ensureProjectAndJobset(
        repo,
        pullRkey ? `pull-${pullRkey}` : "default",
        gitRef,
      );
      const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
        projectId: project.id,
        jobsetId,
        commitSha,
        gitRef,
        trustTier,
      });
      await addEvalBinding(deps.db, {
        evaluationId: evaluation.id,
        platform: "tangled",
        repoDid: repo.repoDid,
        repoName: repo.name,
        pipelineId: evaluation.id,
        pullRkey,
        externalRef,
      });
      await deps.onPipelineRequested?.({
        evaluation,
        created,
        project,
        event: payload,
        repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
        callerDid: auth.did,
      });
      return c.json({
        ci: { pipelines: [evaluation.id] },
        evaluationId: evaluation.id,
        pipelineId: evaluation.id,
        created,
        deduplicated: !created,
        status: evaluation.status,
      });
    }

    const repoDid = payload.repo?.did ?? payload.did;
    const repoName = payload.repo?.name;
    if (!repoName) {
      return c.json({ error: "InvalidRequest", message: "Event must include repo.name" }, 400);
    }
    const repo = await resolveQualifiedRepo(repoDid, repoName);
    if (!repo) {
      return c.json(
        { error: "RepoNotFound", message: `Repository ${repoDid}/${repoName} is not registered` },
        404,
      );
    }

    if (payload.kind === "manual" || payload.kind === "workflow_dispatch") {
      const allowed = isCallerAuthorizedForRepo({
        callerDid: auth.did,
        repoDid: repo.repoDid,
        ownerDid: repo.ownerDid,
        repoAdmitted: repo.repoAdmitted,
        collaborators: repo.collaborators,
        adminDids: deps.adminDids,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
      });
      if (!allowed) {
        return c.json(
          { error: "Forbidden", message: "Caller is not authorized for this repository" },
          403,
        );
      }
    } else if (!repo.knotDid || auth.did !== repo.knotDid) {
      return c.json(
        {
          error: "Forbidden",
          message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
        },
        403,
      );
    }

    const commitSha = payload.rev ?? payload.rkey;
    if (!commitSha) {
      return c.json(
        {
          error: "InvalidRequest",
          message: "Event must include rev or rkey to identify the commit",
        },
        400,
      );
    }
    const { project, jobsetId } = await ensureProjectAndJobset(
      repo,
      payload.pullRkey ? `pull-${payload.pullRkey}` : "default",
      payload.ref ?? null,
    );
    const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
      projectId: project.id,
      jobsetId,
      commitSha,
      gitRef: payload.ref ?? null,
      trustTier:
        payload.kind === "pull_request" || payload.pullRkey
          ? "ephemeral_sandboxed"
          : "trusted_only",
    });
    const externalRef =
      payload.kind === "manual" || payload.kind === "workflow_dispatch"
        ? `manual:${auth.did}`
        : `${payload.kind}:${payload.rkey ?? commitSha}`;
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: evaluation.id,
      pullRkey: payload.pullRkey ?? null,
      externalRef,
    });
    await deps.onPipelineRequested?.({
      evaluation,
      created,
      project,
      event: payload,
      repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
      callerDid: auth.did,
    });
    return c.json({
      ci: { pipelines: [evaluation.id] },
      evaluationId: evaluation.id,
      pipelineId: evaluation.id,
      created,
      deduplicated: !created,
      status: evaluation.status,
    });
  });

  app.post("/xrpc/org.tangled.ci.declareRepo", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.declareRepo");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleDeclareRepoSchema, {
      tangledKeys: ["repo"],
      legacyKeys: ["did", "name", "knot", "rkey", "defaultBranch", "secret"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const declaration = body.data;
    const isAdmin = deps.adminDids?.includes(auth.did) ?? false;

    if ("repo" in declaration) {
      if (!parseRepoIdentifier(declaration.repo)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
      }
      const repo = await resolveRepoByParam(declaration.repo);
      if (!repo || !repo.project) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      const allowed = isCallerAuthorizedForRepo({
        callerDid: auth.did,
        repoDid: repo.repoDid,
        ownerDid: repo.ownerDid,
        repoAdmitted: repo.repoAdmitted,
        adminDids: deps.adminDids,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
        ownerOnly: true,
      });
      if (!allowed) {
        return c.json(
          { error: "Forbidden", message: "Only repository owner may declare repo" },
          403,
        );
      }
      await deps.onRepoDeclared?.({ declaration, project: repo.project, callerDid: auth.did });
      return c.json({ ok: true });
    }

    const validKnot = validateKnotHostOrDid(declaration.knot);
    if (!validKnot) {
      return c.json(
        { error: "InvalidRequest", message: "Field 'knot' must be a valid https host or DID" },
        400,
      );
    }
    if (auth.did !== declaration.did && !isAdmin) {
      return c.json({ error: "Forbidden", message: "Only repository owner may declare repo" }, 403);
    }
    if (
      !isAdmin &&
      !isDidAllowedByAdmission({
        did: auth.did,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
      })
    ) {
      return c.json({ error: "Forbidden", message: "DID is not admitted on this spindle" }, 403);
    }

    const slug = buildTangledProjectSlug(declaration.did, declaration.name);
    const knotDid = normalizeKnotDid(validKnot);
    const project = await upsertProject(deps.db, {
      slug,
      displayName: declaration.name,
      forge: "tangled",
      repoUrl: deriveKnotRepoUrl(validKnot, declaration.did, declaration.name),
      defaultBranch: declaration.defaultBranch ?? "main",
      knotDid,
    });
    await upsertJobset(deps.db, {
      projectId: project.id,
      name: "default",
      branch: declaration.defaultBranch ?? "main",
    });
    declaredRepos.set(slug, {
      did: declaration.did,
      ownerDid: declaration.did,
      name: declaration.name,
      knot: validKnot,
      knotDid,
      defaultBranch: declaration.defaultBranch ?? "main",
      project,
    });
    await deps.onRepoDeclared?.({ declaration, project, callerDid: auth.did });
    return c.json({
      ok: true,
      projectId: project.id,
      slug: project.slug,
      did: declaration.did,
      name: declaration.name,
      knot: validKnot,
    });
  });

  const resolveWorkflowCommit = async (project: Project | null, repo: ResolvedRepo | null) => {
    if (project) {
      const latest = await deps.db.first<{ commit_sha: string }>(
        "SELECT commit_sha FROM evaluations WHERE project_id = ? ORDER BY created_at DESC LIMIT 1",
        [project.id],
      );
      if (latest && isHex40(latest.commit_sha)) {
        return latest.commit_sha;
      }
    }
    if (repo?.knot) {
      const branchCommit = await fetchKnotBranchHeadCommit({
        knot: repo.knot,
        repoDid: repo.repoDid,
        preferredBranch: project?.defaultBranch ?? repo.defaultBranch,
        fetchImpl: deps.fetchImpl,
      });
      if (branchCommit) {
        return branchCommit;
      }
    }
    return zeroCommitSha;
  };

  app.get("/xrpc/org.tangled.ci.listWorkflowDefinitions", async (c) => {
    const repoParam = c.req.query("repo");
    let resolvedProject: Project | null = null;
    let resolvedRepo: ResolvedRepo | null = null;
    if (repoParam !== undefined) {
      if (!parseRepoIdentifier(repoParam)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
      resolvedRepo = await resolveRepoByParam(repoParam);
      if (!resolvedRepo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      resolvedProject = resolvedRepo.project ?? null;
      if (resolvedProject) {
        const access = await authorizePrivateProjectRead({
          project: resolvedProject,
          authorizationHeader: c.req.header("authorization"),
          lxm: "org.tangled.ci.listWorkflowDefinitions",
        });
        if (!access.ok) {
          return c.json({ error: access.error, message: access.message }, access.status);
        }
      }
    }
    const commit = await resolveWorkflowCommit(resolvedProject, resolvedRepo);
    return c.json({
      workflows: [buildWorkflowDefinitionView(commit)],
    });
  });

  app.get("/xrpc/org.tangled.ci.getWorkflowDefinition", async (c) => {
    const requested = c.req.query("workflow") ?? c.req.query("name") ?? c.req.query("path");
    if (!requested) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'workflow' query parameter" },
        400,
      );
    }
    if (requested !== spindleVirtualWorkflowName && requested !== spindleVirtualWorkflowPath) {
      return c.json({ error: "NotFound", message: `Unknown workflow: ${requested}` }, 404);
    }
    return c.json({
      workflow: buildWorkflowDefinitionView(zeroCommitSha),
    });
  });

  app.post("/xrpc/org.tangled.ci.triggerPipeline", async (c) => {
    const auth = await authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.triggerPipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleTriggerPipelineSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const repo = await resolveQualifiedRepo(payload.repo.did, payload.repo.name);
    if (!repo) {
      return c.json(
        {
          error: "RepoNotFound",
          message: `Repository ${payload.repo.did}/${payload.repo.name} is not registered`,
        },
        404,
      );
    }
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Caller is not authorized for this repository" },
        403,
      );
    }
    const commitSha = payload.rev ?? payload.ref ?? repo.defaultBranch;
    const { project, jobsetId } = await ensureProjectAndJobset(
      repo,
      payload.pullRkey ? `pull-${payload.pullRkey}` : "default",
      payload.ref ?? null,
    );
    const forceRetry = payload.inputs?.retry === true;
    const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
      projectId: project.id,
      jobsetId,
      commitSha,
      gitRef: payload.ref ?? null,
      trustTier: payload.pullRkey ? "ephemeral_sandboxed" : "trusted_only",
      retry: forceRetry,
    });
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: evaluation.id,
      pullRkey: payload.pullRkey ?? null,
      externalRef: `manual:${auth.did}`,
    });
    const bindings = await listEvalBindings(deps.db, evaluation.id);
    await deps.onPipelineRequested?.({
      evaluation,
      created,
      project,
      repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
      callerDid: auth.did,
    });
    return c.json({
      pipeline: mapEvaluationToPipelineSummary({
        evaluation,
        projectSlug: project.slug,
        bindings,
        knot: repo.knot,
      }),
      created,
    });
  });

  app.get("/xrpc/org.tangled.ci.queryPipelines", async (c) => {
    if (deps.onCatchupSync) {
      const catchupPromise = deps.onCatchupSync().catch((error) => {
        deps.onCatchupError?.(error);
      });
      if (deps.scheduleBackground) {
        deps.scheduleBackground(catchupPromise);
      } else {
        await catchupPromise;
      }
    }

    const authorizationHeader = c.req.header("authorization");
    let authenticatedDid: string | undefined;
    const repoParam = c.req.query("repo");
    let projectFilterId: string | null = null;
    if (repoParam !== undefined) {
      if (!parseRepoIdentifier(repoParam)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
      const resolvedRepo = await resolveRepoByParam(repoParam);
      if (!resolvedRepo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      if (!resolvedRepo.project) {
        return c.json({ pipelines: [], total: 0 });
      }
      const access = await authorizePrivateProjectRead({
        project: resolvedRepo.project,
        authorizationHeader,
        lxm: "org.tangled.ci.queryPipelines",
      });
      if (!access.ok) {
        return c.json({ error: access.error, message: access.message }, access.status);
      }
      projectFilterId = resolvedRepo.project.id;
    } else if (authorizationHeader) {
      const auth = await authenticate(authorizationHeader, "org.tangled.ci.queryPipelines");
      if (!auth.ok) {
        return c.json({ error: auth.error, message: auth.message }, auth.status);
      }
      authenticatedDid = auth.did;
    }

    const rawLimit = c.req.query("limit");
    let limit = defaultQueryLimit;
    if (rawLimit !== undefined) {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxQueryLimit) {
        return c.json(
          {
            error: "InvalidRequest",
            message: `Query 'limit' must be an integer between 1 and ${maxQueryLimit}`,
          },
          400,
        );
      }
      limit = parsedLimit;
    }

    const rawCursor = c.req.query("cursor");
    let cursorFilter: { createdAt: number; id: string } | null = null;
    if (rawCursor !== undefined) {
      cursorFilter = decodePipelineCursor(rawCursor);
      if (!cursorFilter) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'cursor' parameter" }, 400);
      }
    }

    const commits = collectMultiParam(c.req.query("commits"), c.req.queries("commits"));
    if (commits.length > maxCommitsFilter) {
      return c.json(
        {
          error: "InvalidRequest",
          message: `Query 'commits' supports at most ${maxCommitsFilter} values`,
        },
        400,
      );
    }
    const triggers = collectMultiParam(c.req.query("triggers"), c.req.queries("triggers"));

    const baseConditions: string[] = [];
    const baseParams: Array<string | number> = [];
    if (projectFilterId !== null) {
      baseConditions.push("e.project_id = ?");
      baseParams.push(projectFilterId);
    } else if (!authenticatedDid) {
      baseConditions.push("p.visibility = 'public'");
    }
    if (commits.length > 0) {
      baseConditions.push(`e.commit_sha IN (${commits.map(() => "?").join(", ")})`);
      baseParams.push(...commits);
    }
    const triggerCondition = buildTriggerSqlCondition(triggers);
    if (triggerCondition !== null) {
      baseConditions.push(triggerCondition);
    }

    const baseWhereClause =
      baseConditions.length > 0 ? `WHERE ${baseConditions.join(" AND ")}` : "";

    type PipelineQueryRow = EvaluationLookupRow & {
      project_slug: string;
      repo_did: string | null;
      forge: Project["forge"];
      repo_url: string;
      visibility: Project["visibility"];
    };

    const fetchPage = async (cursor: { createdAt: number; id: string } | null) => {
      const conditions = [...baseConditions];
      const params = [...baseParams];
      if (cursor !== null) {
        conditions.push("(e.created_at < ? OR (e.created_at = ? AND e.id < ?))");
        params.push(cursor.createdAt, cursor.createdAt, cursor.id);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      return deps.db.all<PipelineQueryRow>(
        `SELECT ${evaluationSelectColumns}, p.slug AS project_slug, p.repo_did AS repo_did, p.forge AS forge, p.repo_url AS repo_url, p.visibility AS visibility
         FROM evaluations e
         JOIN projects p ON p.id = e.project_id
         ${whereClause}
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT ?`,
        [...params, limit + 1],
      );
    };

    const checkRowVisibility = async (
      row: {
        project_slug: string;
        repo_did: string | null;
        forge: Project["forge"];
        visibility: Project["visibility"];
      },
      callerDid: string,
      authCache: Map<string, boolean>,
    ): Promise<boolean> => {
      if (row.visibility !== "private") {
        return true;
      }
      const cached = authCache.get(row.project_slug);
      if (cached !== undefined) {
        return cached;
      }
      const parsedRepo = parseSlugToRepo(row.project_slug);
      const declared = declaredRepos.get(row.project_slug);
      const externalRepo =
        row.forge === "tangled" && deps.getRepo
          ? await deps.getRepo(parsedRepo.did, parsedRepo.name)
          : null;
      const repoDid = row.repo_did ?? externalRepo?.did ?? parsedRepo.did;
      const ownerDid =
        ownerDidByRepoDid.get(repoDid) ??
        externalRepo?.ownerDid ??
        declared?.ownerDid ??
        (row.forge === "tangled" ? parsedRepo.did : undefined);
      const allowed = isCallerAuthorizedForRepo({
        callerDid,
        repoDid,
        ownerDid,
        repoAdmitted: externalRepo?.repoAdmitted ?? row.repo_did !== null,
        collaborators: externalRepo?.collaborators ?? declared?.collaborators,
        adminDids: deps.adminDids,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
      });
      authCache.set(row.project_slug, allowed);
      return allowed;
    };

    const visibleRows: PipelineQueryRow[] = [];
    let hasMore = false;
    let nextCursor: string | undefined;
    let total = 0;

    if (projectFilterId === null && authenticatedDid) {
      const authCache = new Map<string, boolean>();
      let scanCursor = cursorFilter;
      let exhausted = false;
      for (let page = 0; page < maxVisibilityScanPages; page += 1) {
        const rows = await fetchPage(scanCursor);
        if (rows.length === 0) {
          exhausted = true;
          break;
        }
        const rawHasMore = rows.length > limit;
        for (const row of rows) {
          if (!(await checkRowVisibility(row, authenticatedDid, authCache))) {
            continue;
          }
          visibleRows.push(row);
          if (visibleRows.length > limit) {
            break;
          }
        }
        if (visibleRows.length > limit) {
          hasMore = true;
          break;
        }
        if (!rawHasMore) {
          exhausted = true;
          break;
        }
        const lastScannedRow = rows[rows.length - 1]!;
        scanCursor = { createdAt: lastScannedRow.created_at, id: lastScannedRow.id };
      }
      if (!hasMore && !exhausted && scanCursor !== null) {
        hasMore = true;
        nextCursor = encodePipelineCursor(scanCursor.createdAt, scanCursor.id);
      }
      const groupedCounts = await deps.db.all<{
        project_slug: string;
        repo_did: string | null;
        forge: Project["forge"];
        visibility: Project["visibility"];
        cnt: number;
      }>(
        `SELECT p.slug AS project_slug, p.repo_did AS repo_did, p.forge AS forge, p.visibility AS visibility, COUNT(*) AS cnt
         FROM evaluations e
         JOIN projects p ON p.id = e.project_id
         ${baseWhereClause}
         GROUP BY e.project_id`,
        baseParams,
      );
      const allowedGroups = await Promise.all(
        groupedCounts.map((group) => checkRowVisibility(group, authenticatedDid, authCache)),
      );
      for (let i = 0; i < groupedCounts.length; i += 1) {
        if (allowedGroups[i]) {
          total += Number(groupedCounts[i]!.cnt);
        }
      }
    } else {
      const [rows, countRow] = await Promise.all([
        fetchPage(cursorFilter),
        deps.db.first<{ total: number }>(
          `SELECT COUNT(*) AS total
           FROM evaluations e
           JOIN projects p ON p.id = e.project_id
           ${baseWhereClause}`,
          baseParams,
        ),
      ]);
      visibleRows.push(...rows);
      hasMore = visibleRows.length > limit;
      total = Number(countRow?.total ?? 0);
    }

    const pageRows = visibleRows.length > limit ? visibleRows.slice(0, limit) : visibleRows;
    const evalIds = pageRows.map((row) => row.id);
    const [bindingsByEval, workflowsByEval] = await Promise.all([
      listEvalBindingsBatch(deps.db, evalIds),
      listWorkflowViewsBatch(deps.db, evalIds),
    ]);
    const pipelines = pageRows.map((row) =>
      mapEvaluationToPipelineView({
        evaluation: mapEvaluationRow(row),
        project: { slug: row.project_slug, repoDid: row.repo_did },
        bindings: bindingsByEval.get(row.id) ?? [],
        preCollapsedWorkflows: workflowsByEval.get(row.id) ?? [],
      }),
    );
    const lastRow = pageRows[pageRows.length - 1];
    const finalCursor =
      nextCursor ??
      (hasMore && lastRow ? encodePipelineCursor(lastRow.created_at, lastRow.id) : undefined);

    return c.json({
      pipelines,
      total,
      ...(finalCursor !== undefined ? { cursor: finalCursor } : {}),
    });
  });

  app.get("/xrpc/org.tangled.ci.getPipeline", async (c) => {
    const pipelineId = c.req.query("pipeline") ?? c.req.query("id");
    if (!pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'pipeline' query parameter" },
        400,
      );
    }
    const repoParam = c.req.query("repo");
    let parsedRepo: ParsedRepoIdentifier | null = null;
    if (repoParam !== undefined) {
      parsedRepo = parseRepoIdentifier(repoParam);
      if (!parsedRepo) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo ${repoParam}` }, 404);
    }
    const access = await authorizePrivateProjectRead({
      project: found.project,
      authorizationHeader: c.req.header("authorization"),
      lxm: "org.tangled.ci.getPipeline",
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const [bindings, builds] = await Promise.all([
      listEvalBindings(deps.db, found.evaluation.id),
      listBuildsForEvaluation(deps.db, found.evaluation.id),
    ]);
    const failureSummaries = await listLatestFailureSummaryBatch(
      deps.db,
      builds.map((build) => build.id),
    );
    const enrichedBuilds: WorkflowBuildItem[] = builds.map((build) => ({
      id: build.id,
      attrPath: build.attrPath,
      system: build.system,
      status: build.status,
      createdAt: build.createdAt,
      finishedAt: build.finishedAt,
      drvPath: build.drvPath,
      nixName: build.nixName,
      isCached: build.isCached,
      error: failureSummaries.get(build.id) ?? null,
      outputs: build.outputs.map((output) => ({ name: output.name, outPath: output.outPath })),
    }));
    return c.json(
      mapEvaluationToPipelineView({
        evaluation: found.evaluation,
        project: found.project,
        bindings,
        builds: enrichedBuilds,
      }),
    );
  });

  app.post("/xrpc/org.tangled.ci.retryPipeline", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.retryPipeline");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleRetryPipelineSchema, {
      tangledKeys: ["repo", "pipeline", "workflows"],
      legacyKeys: ["pipelineId", "jobId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await resolveRepoForProject(found.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Caller is not authorized to retry this pipeline" },
        403,
      );
    }
    const jobId = "pipeline" in payload ? undefined : payload.jobId;
    const workflows = "pipeline" in payload ? payload.workflows : undefined;
    if (workflows && workflows.length > 0) {
      const buildRows = await deps.db.all<WorkflowBuildRow>(
        `SELECT id, evaluation_id, attr_path, system, status, created_at, finished_at
         FROM builds
         WHERE evaluation_id = ?
         ORDER BY attr_path ASC, system ASC, id ASC`,
        [found.evaluation.id],
      );
      const matched = filterWorkflowBuilds(
        assignWorkflowsAndSteps(buildRows.map(mapWorkflowBuildRow)),
        workflows,
      );
      if (matched.length === 0) {
        return c.json(
          { error: "NotFound", message: "No matching workflows found in pipeline" },
          404,
        );
      }
    }
    const retried = deps.onRetry
      ? await deps.onRetry({
          originalEvaluation: found.evaluation,
          project: found.project,
          jobId,
          workflows,
          callerDid: auth.did,
        })
      : await findOrCreateEvaluation(deps.db, {
          projectId: found.project.id,
          jobsetId: found.evaluation.jobsetId,
          commitSha: found.evaluation.commitSha,
          gitRef: found.evaluation.gitRef,
          flakeRef: found.evaluation.flakeRef,
          trustTier: found.evaluation.trustTier,
          retry: true,
        });
    await addEvalBinding(deps.db, {
      evaluationId: retried.evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: retried.evaluation.id,
      externalRef: `retry:${found.evaluation.id}`,
    });
    return c.json({
      pipeline: retried.evaluation.id,
      created: retried.created,
    });
  });

  app.post("/xrpc/org.tangled.ci.cancelPipeline", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.cancelPipeline");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleCancelPipelineSchema, {
      tangledKeys: ["repo", "pipeline"],
      legacyKeys: ["pipelineId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await resolveRepoForProject(found.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Caller is not authorized to cancel this pipeline" },
        403,
      );
    }

    const now = Date.now();
    const { cancelledBuildIds, activeAttempts } = await loadActiveCancellationTargets(
      deps.db,
      found.evaluation.id,
    );
    await cancelActivePipelineRecords(deps.db, found.evaluation.id, now);
    await deps.onCancel?.({
      evaluation: found.evaluation,
      project: found.project,
      cancelledBuildIds,
      activeAttempts,
      reason: body.data.reason,
      callerDid: auth.did,
    });
    await deps.logStreamHub?.closeChannel(
      buildPipelineChannelKey(found.evaluation.id),
      body.data.reason ?? "cancelled",
    );
    return c.json({
      ok: true,
      pipelineId: found.evaluation.id,
      cancelledBuilds: cancelledBuildIds.length,
    });
  });

  app.post("/xrpc/org.tangled.ci.approvePipeline", async (c) => {
    const auth = await authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.approvePipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleApprovePipelineSchema, {
      tangledKeys: ["repo", "pipeline"],
      legacyKeys: ["pipelineId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const approved = "pipeline" in payload ? (payload.approved ?? true) : payload.approved;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await resolveRepoForProject(found.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
      ownerOnly: true,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Only repository owner or admin may approve pipelines" },
        403,
      );
    }
    if (!approved) {
      const { cancelledBuildIds, activeAttempts } = await loadActiveCancellationTargets(
        deps.db,
        found.evaluation.id,
      );
      await cancelActivePipelineRecords(deps.db, found.evaluation.id, Date.now());
      await deps.onCancel?.({
        evaluation: found.evaluation,
        project: found.project,
        cancelledBuildIds,
        activeAttempts,
        reason: body.data.comment ?? "rejected",
        callerDid: auth.did,
      });
      await deps.logStreamHub?.closeChannel(
        buildPipelineChannelKey(found.evaluation.id),
        body.data.comment ?? "rejected",
      );
    }
    // Leave trust_tier unchanged so approved fork PRs stay sandboxed unless explicitly promoted by caller
    await deps.onApprove?.({
      evaluation: found.evaluation,
      project: found.project,
      approved,
      comment: body.data.comment,
      callerDid: auth.did,
    });
    return c.json({
      ok: true,
      pipelineId: found.evaluation.id,
      approved,
    });
  });

  const authorizeSecretAccess = async (params: {
    callerDid: string;
    repoParam: string;
  }): Promise<
    | { ok: true; repo: ResolvedRepo }
    | { ok: false; status: 400 | 403 | 404; error: string; message: string }
  > => {
    if (!parseRepoIdentifier(params.repoParam)) {
      return {
        ok: false,
        status: 400,
        error: "InvalidRequest",
        message: "Invalid 'repo' identifier",
      };
    }
    const repo = await resolveRepoByParam(params.repoParam);
    if (!repo) {
      return {
        ok: false,
        status: 404,
        error: "RepoNotFound",
        message: "Repository is not indexed on this spindle",
      };
    }
    const allowed = isCallerAuthorizedForRepo({
      callerDid: params.callerDid,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
      ownerOnly: true,
    });
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden",
        message: "Caller is not authorized to manage secrets for this repository",
      };
    }
    return { ok: true, repo };
  };

  app.get("/xrpc/org.tangled.secret.listSecrets", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await authenticate(
      c.req.header("authorization"),
      "org.tangled.secret.listSecrets",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const repoParam = c.req.query("repo");
    if (!repoParam) {
      return c.json({ error: "InvalidRequest", message: "Missing 'repo' query parameter" }, 400);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const rows = await deps.db.all<SecretMetadataRow>(
      `SELECT secret_key, created_by, created_at
       FROM spindle_secrets
       WHERE repo_did = ?
       ORDER BY created_at ASC, secret_key ASC`,
      [access.repo.repoDid],
    );
    return c.json({
      secrets: rows.map((row) => ({
        repo: access.repo.repoDid,
        key: row.secret_key,
        createdBy: row.created_by,
        createdAt: new Date(row.created_at).toISOString(),
      })),
    });
  });

  app.post("/xrpc/org.tangled.secret.addSecret", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.secret.addSecret");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleAddSecretSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam: body.data.repo,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const sealed = await encryptSpindleSecret({
      masterSecret,
      repoDid: access.repo.repoDid,
      secretKey: body.data.key,
      plaintext: body.data.value,
    });
    const now = Date.now();
    const updated = await deps.db.run(
      `UPDATE spindle_secrets
       SET ciphertext = ?, iv = ?, created_by = ?, created_at = ?
       WHERE repo_did = ? AND secret_key = ?`,
      [sealed.ciphertext, sealed.iv, auth.did, now, access.repo.repoDid, body.data.key],
    );
    if (updated.changes === 0) {
      // Enforce the per-repo cap atomically in SQL so concurrent writes cannot exceed maxSecretsPerRepo
      const inserted = await deps.db.run(
        `INSERT OR IGNORE INTO spindle_secrets (repo_did, secret_key, ciphertext, iv, created_by, created_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM spindle_secrets WHERE repo_did = ?) < ?`,
        [
          access.repo.repoDid,
          body.data.key,
          sealed.ciphertext,
          sealed.iv,
          auth.did,
          now,
          access.repo.repoDid,
          maxSecretsPerRepo,
        ],
      );
      if (inserted.changes === 0) {
        return c.json(
          {
            error: "LimitExceeded",
            message: `Repository secret limit reached (${maxSecretsPerRepo})`,
          },
          400,
        );
      }
    }
    return c.json({ ok: true, key: body.data.key });
  });

  app.post("/xrpc/org.tangled.secret.removeSecret", async (c) => {
    const masterSecret = resolveSpindleSecretMaster(deps.config);
    if (!masterSecret) {
      return c.json(
        {
          error: "SecretsNotConfigured",
          message: "Spindle secret encryption key is not configured",
        },
        503,
      );
    }
    const auth = await authenticate(
      c.req.header("authorization"),
      "org.tangled.secret.removeSecret",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleRemoveSecretSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const access = await authorizeSecretAccess({
      callerDid: auth.did,
      repoParam: body.data.repo,
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const deleted = await deleteSpindleSecret(deps.db, access.repo.repoDid, body.data.key);
    return c.json({ ok: true, deleted });
  });

  app.get("/xrpc/org.tangled.ci.subscribePipelineLogs", async (c) => {
    const repoParam = c.req.query("repo");
    const pipelineId = c.req.query("pipeline");
    if (!repoParam || !pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Query parameters 'repo' and 'pipeline' are required" },
        400,
      );
    }
    const parsedRepo = parseRepoIdentifier(repoParam);
    if (!parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
    }
    const rawCursor = c.req.query("cursor");
    let afterId = 0;
    if (rawCursor !== undefined) {
      const parsedCursor = Number(rawCursor);
      if (!Number.isInteger(parsedCursor) || parsedCursor < 0) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'cursor' parameter" }, 400);
      }
      afterId = parsedCursor;
    }

    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (!repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo ${repoParam}` }, 404);
    }

    const authorizationHeader = c.req.header("authorization");
    const subprotocolAuth = authorizationHeader
      ? null
      : extractWebSocketSubprotocolAuth(c.req.header("sec-websocket-protocol"));
    const access = await authorizePrivateProjectRead({
      project: found.project,
      authorizationHeader,
      subprotocolToken: subprotocolAuth?.token,
      lxm: "org.tangled.ci.subscribePipelineLogs",
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    // Verify subprotocol JWT on public repos too before echoing tangled.token
    if (found.project.visibility === "public" && subprotocolAuth) {
      const auth = await authenticate(
        undefined,
        "org.tangled.ci.subscribePipelineLogs",
        subprotocolAuth.token,
      );
      if (!auth.ok) {
        return c.json({ error: auth.error, message: auth.message }, auth.status);
      }
    }

    const upgrade = c.req.header("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return c.json({ error: "UpgradeRequired", message: "WebSocket upgrade required" }, 426, {
        upgrade: "websocket",
      });
    }
    if (!deps.logStreamUpgrade) {
      return c.json(
        { error: "NotImplemented", message: "WebSocket log stream upgrade is not configured" },
        501,
      );
    }

    const workflowFilters = collectMultiParam(c.req.query("workflows"), c.req.queries("workflows"));
    if (workflowFilters.length > maxWorkflowFilters) {
      return c.json(
        {
          error: "InvalidRequest",
          message: `Query 'workflows' supports at most ${maxWorkflowFilters} values`,
        },
        400,
      );
    }
    const buildRows = await deps.db.all<WorkflowBuildRow>(
      `SELECT b.id, b.evaluation_id, b.attr_path, b.system, b.status, b.created_at, b.finished_at,
              b.drv_path, b.nix_name, b.is_cached
       FROM builds b
       WHERE b.evaluation_id = ?
       ORDER BY b.attr_path ASC, b.system ASC, b.id ASC`,
      [found.evaluation.id],
    );
    const workflowBuilds = buildRows.map(mapWorkflowBuildRow);
    const plan = assignWorkflowsAndSteps(workflowBuilds);
    const matchedAssignments = filterWorkflowBuilds(plan, workflowFilters);
    const matchedBuildIds = matchedAssignments.map((entry) => entry.build.id);

    const [outputsByBuild, attemptsByBuild] = await Promise.all([
      listBuildOutputsBatch(deps.db, matchedBuildIds),
      listBuildAttemptsBatch(deps.db, matchedBuildIds),
    ]);
    for (const assignment of matchedAssignments) {
      const outputs = outputsByBuild.get(assignment.build.id);
      if (outputs) {
        assignment.build.outputs = outputs;
      }
      const attempts = attemptsByBuild.get(assignment.build.id);
      if (attempts) {
        assignment.build.attempts = attempts;
        const latestFailed = [...attempts]
          .toReversed()
          .find((entry) => entry.failureMessage !== null || entry.failureKind !== null);
        if (latestFailed) {
          assignment.build.error = latestFailed.failureMessage ?? latestFailed.failureKind;
        }
      }
    }

    const chunks: LogChunkRecord[] = [];
    let backfillBytes = 0;
    let pageAfterId = afterId;
    const shouldQueryChunks = workflowFilters.length === 0 || matchedAssignments.length > 0;

    // Fetch log chunks in bounded pages so the 2 MiB budget stops D1 reads before materializing 500 large blobs
    if (shouldQueryChunks) {
      while (chunks.length < maxTotalBackfillChunks && backfillBytes < maxTotalBackfillBytes) {
        const remaining = Math.min(logChunkPageSize, maxTotalBackfillChunks - chunks.length);
        let rows: LogChunkJoinRow[];
        if (workflowFilters.length === 0) {
          rows = await deps.db.all<LogChunkJoinRow>(
            `SELECT l.* FROM log_chunks l
             JOIN builds b ON b.id = l.build_id
             WHERE b.evaluation_id = ? AND l.id > ?
             ORDER BY l.id ASC LIMIT ?`,
            [found.evaluation.id, pageAfterId, remaining],
          );
        } else if (matchedAssignments.length <= maxInClauseParams) {
          const matchedIds = matchedAssignments.map((entry) => entry.build.id);
          const placeholders = matchedIds.map(() => "?").join(", ");
          rows = await deps.db.all<LogChunkJoinRow>(
            `SELECT l.* FROM log_chunks l
             WHERE l.build_id IN (${placeholders}) AND l.id > ?
             ORDER BY l.id ASC LIMIT ?`,
            [...matchedIds, pageAfterId, remaining],
          );
        } else {
          const placeholders = workflowFilters.map(() => "?").join(", ");
          rows = await deps.db.all<LogChunkJoinRow>(
            `SELECT l.* FROM log_chunks l
             JOIN builds b ON b.id = l.build_id
             WHERE b.evaluation_id = ?
               AND l.id > ?
               AND (
                 b.attr_path IN (${placeholders})
                 OR b.system IN (${placeholders})
                 OR b.id IN (${placeholders})
               )
             ORDER BY l.id ASC LIMIT ?`,
            [
              found.evaluation.id,
              pageAfterId,
              ...workflowFilters,
              ...workflowFilters,
              ...workflowFilters,
              remaining,
            ],
          );
        }
        if (rows.length === 0) {
          break;
        }
        let hitBudget = false;
        for (const row of rows) {
          const record = mapChunkRow(row);
          if (chunks.length > 0 && backfillBytes + record.byteLength > maxTotalBackfillBytes) {
            hitBudget = true;
            break;
          }
          chunks.push(record);
          backfillBytes += record.byteLength;
          pageAfterId = record.id;
        }
        if (hitBudget || rows.length < remaining) {
          break;
        }
      }
    }

    const hydratedGitHubJobs = new Map<string, HydratedGitHubActionsJob>();
    if (afterId === 0 && !plan.collapsed && deps.hydrateGitHubJob) {
      const chunkBuildIds = new Set(chunks.map((chunk) => chunk.buildId));
      const hydrationTargets = matchedAssignments
        .filter(
          (assignment) =>
            !chunkBuildIds.has(assignment.build.id) &&
            assignment.build.drvPath !== undefined &&
            parseGitHubActionsJobDrvPath(assignment.build.drvPath) !== null,
        )
        .slice(0, maxConcurrentJobHydrations);
      if (hydrationTargets.length > 0) {
        const bindings = await listEvalBindings(deps.db, found.evaluation.id);
        const results = await Promise.all(
          hydrationTargets.map(async (assignment) => {
            try {
              const hydrated = await deps.hydrateGitHubJob!({
                evaluationId: found.evaluation.id,
                project: found.project,
                bindings,
                build: assignment.build,
              });
              return hydrated ? ([assignment.build.id, hydrated] as const) : null;
            } catch (error) {
              deps.onCatchupError?.(error);
              return null;
            }
          }),
        );
        for (const result of results) {
          if (result) {
            hydratedGitHubJobs.set(result[0], result[1]);
          }
        }
      }
    }

    const isTerminal = isTerminalEvaluationStatus(found.evaluation.status);
    const backfillBinaryFrames = buildLogBackfillCborFrames({
      evaluationId: found.evaluation.id,
      evaluationStatus: found.evaluation.status,
      evalError: found.evaluation.evalError,
      startedAt: found.evaluation.startedAt,
      finishedAt: found.evaluation.finishedAt,
      plan,
      totalBuildCount: workflowBuilds.length,
      matchedAssignments,
      chunks,
      publicBaseUrl: deps.config.publicBaseUrl,
      isTerminal,
      hydratedGitHubJobs,
    });

    const readMissedChunks = async (cursorAfter: number): Promise<Uint8Array<ArrayBuffer>[]> => {
      if (!shouldQueryChunks) {
        return [];
      }
      const missed: LogChunkRecord[] = [];
      let missedBytes = 0;
      let cursor = cursorAfter;
      while (missed.length < logChunkPageSize && missedBytes < maxTotalBackfillBytes) {
        const remaining = logChunkPageSize - missed.length;
        const rows =
          workflowFilters.length === 0
            ? await deps.db.all<LogChunkJoinRow>(
                `SELECT l.* FROM log_chunks l
                 JOIN builds b ON b.id = l.build_id
                 WHERE b.evaluation_id = ? AND l.id > ?
                 ORDER BY l.id ASC LIMIT ?`,
                [found.evaluation.id, cursor, remaining],
              )
            : matchedAssignments.length <= maxInClauseParams
              ? await deps.db.all<LogChunkJoinRow>(
                  `SELECT l.* FROM log_chunks l
                   WHERE l.build_id IN (${matchedAssignments.map(() => "?").join(", ")}) AND l.id > ?
                   ORDER BY l.id ASC LIMIT ?`,
                  [...matchedAssignments.map((entry) => entry.build.id), cursor, remaining],
                )
              : await deps.db.all<LogChunkJoinRow>(
                  `SELECT l.* FROM log_chunks l
                   JOIN builds b ON b.id = l.build_id
                   WHERE b.evaluation_id = ?
                     AND l.id > ?
                     AND (
                       b.attr_path IN (${workflowFilters.map(() => "?").join(", ")})
                       OR b.system IN (${workflowFilters.map(() => "?").join(", ")})
                       OR b.id IN (${workflowFilters.map(() => "?").join(", ")})
                     )
                   ORDER BY l.id ASC LIMIT ?`,
                  [
                    found.evaluation.id,
                    cursor,
                    ...workflowFilters,
                    ...workflowFilters,
                    ...workflowFilters,
                    remaining,
                  ],
                );
        if (rows.length === 0) {
          break;
        }
        let hitBudget = false;
        for (const row of rows) {
          const record = mapChunkRow(row);
          if (missed.length > 0 && missedBytes + record.byteLength > maxTotalBackfillBytes) {
            hitBudget = true;
            break;
          }
          missed.push(record);
          missedBytes += record.byteLength;
          cursor = record.id;
        }
        if (hitBudget || rows.length < remaining) {
          break;
        }
      }
      if (missed.length === 0) {
        return [];
      }
      const encoded: Uint8Array<ArrayBuffer>[] = [];
      let missedLinesEmitted = 0;
      for (const chunk of missed) {
        const assignment = plan.stepByBuildId.get(chunk.buildId);
        const workflow = assignment?.workflowId ?? spindleVirtualWorkflowName;
        let step = assignment?.step ?? 1;
        // Match backfill's per-attempt step numbering when replaying multi-attempt builds
        if (!plan.collapsed && assignment?.build.attempts && assignment.build.attempts.length > 1) {
          const sortedAttempts = [...assignment.build.attempts].toSorted(
            (a, b) => a.attemptNo - b.attemptNo,
          );
          const idx = chunk.attemptId
            ? sortedAttempts.findIndex((entry) => entry.id === chunk.attemptId)
            : -1;
          step = idx !== -1 ? idx + 1 : sortedAttempts.length;
        }
        const stream = chunk.stream === "stderr" ? "stderr" : "stdout";
        const time = new Date(chunk.createdAt).toISOString();
        for (const line of splitLogChunkLines(decodeUtf8(chunk.payload))) {
          if (missedLinesEmitted >= maxBackfillLines) {
            return encoded;
          }
          encoded.push(
            encodeAtprotoEventFrame(
              { op: 1, t: "#data" },
              {
                workflow,
                step,
                content: line,
                stream,
                time,
              },
            ),
          );
          missedLinesEmitted += 1;
        }
      }
      return encoded;
    };

    const isNowTerminal = async (): Promise<boolean> => {
      const row = await deps.db.first<{ status: Evaluation["status"] }>(
        "SELECT status FROM evaluations WHERE id = ?",
        [found.evaluation.id],
      );
      return row !== null && isTerminalEvaluationStatus(row.status);
    };

    return deps.logStreamUpgrade({
      request: c.req.raw,
      channelKey: buildPipelineChannelKey(found.evaluation.id),
      evaluationId: found.evaluation.id,
      backfillFrames: [],
      backfillBinaryFrames,
      lastBackfillCursor: pageAfterId,
      readMissedChunks,
      isNowTerminal,
      responseProtocol: subprotocolAuth?.responseProtocol,
      isTerminal,
    });
  });

  return app;
}
