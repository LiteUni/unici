import type { SqlDatabase, SqlParam } from "../../db/database.ts";
import {
  getResourceLedgerEntry,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  listEvalBindings,
  readLogChunks,
  type LogChunkRecord,
} from "../../db/repository.ts";
import type {
  Attempt,
  AttemptStatus,
  Build,
  BuildOutput,
  BuildStatus,
  EvalBinding,
  Evaluation,
  EvaluationStatus,
  FailureKind,
  ForgeKind,
  Jobset,
  Project,
  ResourceLedgerEntry,
  TrustTier,
  Visibility,
} from "../../../shared/protocol.ts";
import { isAsciiDigits } from "../../../shared/hydra-id.ts";
import { terminalBuildStatuses } from "../../../shared/protocol.ts";
import { isFailingBuildStatus, isPassingBuildStatus, type JobsetEvalCounts } from "./diff.ts";

const evaluationSummaryColumns =
  "e.id, e.project_id, e.jobset_id, e.commit_sha, e.run_seq, e.git_ref, e.flake_ref, e.hydra_id, e.status, e.trust_tier, e.eval_error, e.started_at, e.finished_at, e.created_at";
const evaluationDetailColumns = `${evaluationSummaryColumns}, e.flake_lock`;
const maxAllLogChunks = 2000;
const maxAllLogBytes = 4 * 1024 * 1024;
// Cap per-query chunk counts because attemptComplete allows 1 MiB chunks and D1 caps results at 50 MB
const logBatchSize = 25;
export const defaultMatrixEvalLimit = 10;
const maxMatrixEvalLimit = 20;
const matrixPairBatchSize = 35;
export const defaultMatrixRowLimit = 200;
export const defaultJobHistoryLimit = 50;

interface ProjectRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  forge: ForgeKind;
  repo_url: string;
  default_branch: string;
  visibility: Visibility;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface JobsetRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  branch: string | null;
  flake_ref: string | null;
  enabled: number;
  hidden: number;
  check_interval_sec: number;
  scheduling_shares: number;
  keep_nr: number;
  created_at: number;
  updated_at: number;
}

interface EvaluationRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  flake_lock?: string | null;
  hydra_id: number | null;
  status: EvaluationStatus;
  trust_tier: TrustTier;
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
}

interface EvaluationJoinedRow extends EvaluationRow {
  project_slug: string;
  jobset_name: string;
}

interface BuildRow {
  id: string;
  evaluation_id: string;
  project_id: string;
  jobset_id: string;
  attr_path: string;
  system: string;
  drv_path: string;
  nix_name: string;
  hydra_id: number | null;
  status: BuildStatus;
  trust_tier: TrustTier;
  priority: number;
  is_cached: number;
  depends_on_drv_paths: string;
  current_attempt_id: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface BuildOutputRow {
  id: string;
  build_id: string;
  name: string;
  out_path: string;
  nar_hash: string | null;
  nar_size: number | null;
}

interface ActiveAttemptJoinedRow {
  id: string;
  build_id: string;
  attempt_no: number;
  provider_id: string | null;
  runner_name: string | null;
  external_run_id: string | null;
  status: AttemptStatus;
  failure_kind: FailureKind | null;
  failure_message: string | null;
  exit_code: number | null;
  memory_mb_hint: number | null;
  disk_gb_hint: number | null;
  started_at: number;
  last_heartbeat_at: number | null;
  finished_at: number | null;
  created_at: number;
  attr_path: string;
  system: string;
  project_slug: string;
  jobset_name: string;
}

export interface EvalBuildCounts {
  total: number;
  cached: number;
  succeeded: number;
  failed: number;
  running: number;
  queued: number;
  blocked: number;
}

export interface EvaluationSummary {
  evaluation: Evaluation;
  projectSlug: string;
  jobsetName: string;
  buildCounts: EvalBuildCounts;
}

export interface DashboardProjectRow {
  project: Project;
  jobsetCount: number;
  latestEvaluation: EvaluationSummary | null;
}

export interface ActiveAttemptItem {
  attempt: Attempt;
  attrPath: string;
  system: string;
  projectSlug: string;
  jobsetName: string;
}

export interface EvalCursor {
  createdAt: number;
  id: string;
}

export interface PaginatedEvaluations {
  items: EvaluationSummary[];
  nextCursor: string | null;
}

export interface EvaluationDetail {
  evaluation: Evaluation;
  project: Project;
  jobset: Jobset;
  bindings: EvalBinding[];
  builds: Build[];
  previousEvaluation: Evaluation | null;
  previousBuilds: Build[] | null;
  attemptCountsByBuild: Map<string, number>;
}

export interface BuildDetail {
  build: Build;
  evaluation: Evaluation;
  project: Project;
  jobset: Jobset;
  attempts: Attempt[];
  resourceLedger: ResourceLedgerEntry | null;
  logChunks: LogChunkRecord[];
  logsTruncated: boolean;
  logsExpanded: boolean;
}

export type BuildFilterStatus = "all" | "failing" | "changed" | "uncached";

export interface JobFilterParams {
  q: string;
  system: string;
  status: BuildFilterStatus;
}

export interface JobsetMatrixCell {
  buildId: string;
  status: BuildStatus;
  isCached: boolean;
  hydraId: number | null;
}

export interface JobsetMatrixRow {
  attrPath: string;
  system: string;
  cellsByEvalId: Map<string, JobsetMatrixCell>;
}

export interface JobsetMatrix {
  evaluations: Evaluation[];
  rows: JobsetMatrixRow[];
  availableSystems: string[];
  totalMatchedRows: number;
  totalUnfilteredRows: number;
  truncated: boolean;
  evalLimit: number;
  rowLimit: number;
}

export interface JobHistoryEntry {
  build: Build;
  evaluation: Evaluation;
  attempts: Attempt[];
}

export interface JobHistoryDetail {
  availableSystems: string[];
  latest: JobHistoryEntry | null;
  latestFinished: JobHistoryEntry | null;
  history: JobHistoryEntry[];
}

export interface LatestFinishedBuildItem {
  build: Build;
  project: Project;
  jobset: Jobset;
  attempts: Attempt[];
  evaluationHydraId: number | null;
}

export type ShieldStatus = "passing" | "failing" | "running" | "unknown";

function emptyEvalBuildCounts(): EvalBuildCounts {
  return {
    total: 0,
    cached: 0,
    succeeded: 0,
    failed: 0,
    running: 0,
    queued: 0,
    blocked: 0,
  };
}

function mapProject(row: ProjectRow): Project {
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapJobset(row: JobsetRow): Jobset {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    branch: row.branch,
    flakeRef: row.flake_ref,
    enabled: row.enabled === 1,
    hidden: row.hidden === 1,
    checkIntervalSec: row.check_interval_sec,
    schedulingShares: row.scheduling_shares,
    keepNr: row.keep_nr,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEvaluation(row: EvaluationRow): Evaluation {
  return {
    id: row.id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    commitSha: row.commit_sha,
    runSeq: row.run_seq,
    gitRef: row.git_ref,
    flakeRef: row.flake_ref,
    ...(row.flake_lock !== undefined ? { flakeLock: row.flake_lock } : {}),
    hydraId: row.hydra_id,
    status: row.status,
    trustTier: row.trust_tier,
    evalError: row.eval_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function mapBuildOutput(row: BuildOutputRow): BuildOutput {
  return {
    id: row.id,
    buildId: row.build_id,
    name: row.name,
    outPath: row.out_path,
    narHash: row.nar_hash,
    narSize: row.nar_size,
  };
}

function mapBuild(row: BuildRow, outputs: BuildOutput[]): Build {
  return {
    id: row.id,
    evaluationId: row.evaluation_id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    attrPath: row.attr_path,
    system: row.system,
    drvPath: row.drv_path,
    nixName: row.nix_name,
    hydraId: row.hydra_id,
    status: row.status,
    trustTier: row.trust_tier,
    priority: row.priority,
    isCached: row.is_cached === 1,
    dependsOnDrvPaths: JSON.parse(row.depends_on_drv_paths) as string[],
    currentAttemptId: row.current_attempt_id,
    outputs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function encodeEvalCursor(cursor: EvalCursor): string {
  return `${cursor.createdAt}:${cursor.id}`;
}

export function parseEvalCursor(raw: string): EvalCursor | null {
  const separator = raw.indexOf(":");
  if (separator <= 0 || separator === raw.length - 1) {
    return null;
  }
  const timestampPart = raw.slice(0, separator);
  const idPart = raw.slice(separator + 1);
  if (!isAsciiDigits(timestampPart)) {
    return null;
  }
  const createdAt = Number(timestampPart);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || idPart.length === 0) {
    return null;
  }
  return { createdAt, id: idPart };
}

const maxInClauseParams = 80;

async function loadBuildCountsByEvalIds(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, EvalBuildCounts>> {
  const map = new Map<string, EvalBuildCounts>();
  if (evaluationIds.length === 0) {
    return map;
  }
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batch = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<{
      evaluation_id: string;
      status: BuildStatus;
      count: number;
    }>(
      `SELECT evaluation_id, status, COUNT(*) AS count
       FROM builds
       WHERE evaluation_id IN (${placeholders})
       GROUP BY evaluation_id, status`,
      [...batch],
    );
    for (const row of rows) {
      let counts = map.get(row.evaluation_id);
      if (!counts) {
        counts = emptyEvalBuildCounts();
        map.set(row.evaluation_id, counts);
      }
      counts.total += row.count;
      switch (row.status) {
        case "cached":
          counts.cached += row.count;
          break;
        case "succeeded":
          counts.succeeded += row.count;
          break;
        case "running":
          counts.running += row.count;
          break;
        case "queued":
          counts.queued += row.count;
          break;
        case "blocked":
          counts.blocked += row.count;
          break;
        case "failed_build":
        case "dependency_failed":
        case "aborted_infra":
        case "cancelled":
          counts.failed += row.count;
          break;
      }
    }
  }
  return map;
}

async function attachEvalSummaries(
  db: SqlDatabase,
  rows: readonly EvaluationJoinedRow[],
): Promise<EvaluationSummary[]> {
  const countsByEval = await loadBuildCountsByEvalIds(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    evaluation: mapEvaluation(row),
    projectSlug: row.project_slug,
    jobsetName: row.jobset_name,
    buildCounts: countsByEval.get(row.id) ?? emptyEvalBuildCounts(),
  }));
}

export async function loadDashboardData(db: SqlDatabase): Promise<{
  projects: DashboardProjectRow[];
  recentEvaluations: EvaluationSummary[];
  activeAttempts: ActiveAttemptItem[];
  totalJobsets: number;
}> {
  const [projectRows, jobsetCountRows, recentEvalRows, activeAttemptRows] = await Promise.all([
    db.all<ProjectRow>("SELECT * FROM projects WHERE visibility = 'public' ORDER BY slug ASC"),
    db.all<{ project_id: string; count: number }>(
      `SELECT j.project_id, COUNT(*) AS count
       FROM jobsets j
       JOIN projects p ON p.id = j.project_id
       WHERE p.visibility = 'public'
       GROUP BY j.project_id`,
    ),
    db.all<EvaluationJoinedRow>(
      `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, j.name AS jobset_name
       FROM evaluations e
       JOIN projects p ON p.id = e.project_id
       JOIN jobsets j ON j.id = e.jobset_id
       WHERE p.visibility = 'public'
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT 15`,
    ),
    db.all<ActiveAttemptJoinedRow>(
      `SELECT a.*, b.attr_path, b.system, p.slug AS project_slug, j.name AS jobset_name
       FROM attempts a
       JOIN builds b ON b.id = a.build_id
       JOIN projects p ON p.id = b.project_id
       JOIN jobsets j ON j.id = b.jobset_id
       WHERE a.status IN ('dispatched', 'running') AND p.visibility = 'public'
       ORDER BY a.attempt_no DESC, a.started_at DESC
       LIMIT 20`,
    ),
  ]);

  // Correlated LIMIT 1 subquery uses idx_evaluations_project_latest in one SQL request without scanning history
  const latestProjectEvalRows = await db.all<EvaluationJoinedRow>(
    `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, j.name AS jobset_name
     FROM projects p
     JOIN evaluations e ON e.id = (
       SELECT e2.id
       FROM evaluations e2
       WHERE e2.project_id = p.id
       ORDER BY e2.created_at DESC, e2.run_seq DESC, e2.id DESC
       LIMIT 1
     )
     JOIN jobsets j ON j.id = e.jobset_id
     WHERE p.visibility = 'public'`,
  );

  const jobsetCounts = new Map(jobsetCountRows.map((row) => [row.project_id, row.count]));
  let totalJobsets = 0;
  for (const row of jobsetCountRows) {
    totalJobsets += row.count;
  }

  const allEvalRows = [...recentEvalRows, ...latestProjectEvalRows];
  const uniqueEvalIds = [...new Set(allEvalRows.map((row) => row.id))];
  const countsByEval = await loadBuildCountsByEvalIds(db, uniqueEvalIds);

  const latestByProject = new Map<string, EvaluationSummary>();
  for (const row of latestProjectEvalRows) {
    latestByProject.set(row.project_id, {
      evaluation: mapEvaluation(row),
      projectSlug: row.project_slug,
      jobsetName: row.jobset_name,
      buildCounts: countsByEval.get(row.id) ?? emptyEvalBuildCounts(),
    });
  }

  const projects: DashboardProjectRow[] = projectRows.map((row) => ({
    project: mapProject(row),
    jobsetCount: jobsetCounts.get(row.id) ?? 0,
    latestEvaluation: latestByProject.get(row.id) ?? null,
  }));

  const recentEvaluations: EvaluationSummary[] = recentEvalRows.map((row) => ({
    evaluation: mapEvaluation(row),
    projectSlug: row.project_slug,
    jobsetName: row.jobset_name,
    buildCounts: countsByEval.get(row.id) ?? emptyEvalBuildCounts(),
  }));

  const activeAttempts: ActiveAttemptItem[] = activeAttemptRows.map((row) => ({
    attempt: {
      id: row.id,
      buildId: row.build_id,
      attemptNo: row.attempt_no,
      providerId: row.provider_id,
      runnerName: row.runner_name,
      externalRunId: row.external_run_id,
      status: row.status,
      failureKind: row.failure_kind,
      failureMessage: row.failure_message,
      exitCode: row.exit_code,
      memoryMbHint: row.memory_mb_hint,
      diskGbHint: row.disk_gb_hint,
      startedAt: row.started_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      finishedAt: row.finished_at,
      createdAt: row.created_at,
    },
    attrPath: row.attr_path,
    system: row.system,
    projectSlug: row.project_slug,
    jobsetName: row.jobset_name,
  }));

  return { projects, recentEvaluations, activeAttempts, totalJobsets };
}

function applyBuildStatusCount(counts: JobsetEvalCounts, status: BuildStatus, count: number): void {
  switch (status) {
    case "blocked":
    case "queued":
    case "running":
      counts.scheduledCount += count;
      break;
    case "cached":
    case "succeeded":
      counts.succeededCount += count;
      break;
    case "failed_build":
    case "dependency_failed":
    case "aborted_infra":
    case "cancelled":
      counts.failedCount += count;
      break;
  }
}

export async function loadJobsetCountsForProject(
  db: SqlDatabase,
  projectId: string,
): Promise<Map<string, JobsetEvalCounts>> {
  const [evalAggRows, buildStatusRows] = await Promise.all([
    db.all<{ jobset_id: string; eval_count: number; last_checked: number | null }>(
      `SELECT jobset_id, COUNT(*) AS eval_count, MAX(created_at) AS last_checked
       FROM evaluations
       WHERE project_id = ?
       GROUP BY jobset_id`,
      [projectId],
    ),
    db.all<{ jobset_id: string; status: BuildStatus; count: number }>(
      `SELECT b.jobset_id, b.status, COUNT(*) AS count
       FROM builds b
       JOIN jobsets j ON j.id = b.jobset_id
       WHERE j.project_id = ?
       GROUP BY b.jobset_id, b.status`,
      [projectId],
    ),
  ]);
  const countsByJobset = new Map<string, JobsetEvalCounts>();
  const ensure = (jobsetId: string): JobsetEvalCounts => {
    let counts = countsByJobset.get(jobsetId);
    if (!counts) {
      counts = {
        evalCount: 0,
        scheduledCount: 0,
        succeededCount: 0,
        failedCount: 0,
        lastCheckedAtMs: null,
      };
      countsByJobset.set(jobsetId, counts);
    }
    return counts;
  };
  for (const row of evalAggRows) {
    const counts = ensure(row.jobset_id);
    counts.evalCount = row.eval_count;
    counts.lastCheckedAtMs = row.last_checked;
  }
  for (const row of buildStatusRows) {
    applyBuildStatusCount(ensure(row.jobset_id), row.status, row.count);
  }
  return countsByJobset;
}

export async function loadJobsetCounts(
  db: SqlDatabase,
  jobsetId: string,
): Promise<JobsetEvalCounts> {
  const [evalAgg, buildStatusRows] = await Promise.all([
    db.first<{ eval_count: number; last_checked: number | null }>(
      "SELECT COUNT(*) AS eval_count, MAX(created_at) AS last_checked FROM evaluations WHERE jobset_id = ?",
      [jobsetId],
    ),
    db.all<{ status: BuildStatus; count: number }>(
      "SELECT status, COUNT(*) AS count FROM builds WHERE jobset_id = ? GROUP BY status",
      [jobsetId],
    ),
  ]);
  const counts: JobsetEvalCounts = {
    evalCount: evalAgg?.eval_count ?? 0,
    scheduledCount: 0,
    succeededCount: 0,
    failedCount: 0,
    lastCheckedAtMs: evalAgg?.last_checked ?? null,
  };
  for (const row of buildStatusRows) {
    applyBuildStatusCount(counts, row.status, row.count);
  }
  return counts;
}

export async function loadProjectEvaluations(
  db: SqlDatabase,
  projectId: string,
  limit: number,
): Promise<EvaluationSummary[]> {
  const rows = await db.all<EvaluationJoinedRow>(
    `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, j.name AS jobset_name
     FROM evaluations e
     JOIN projects p ON p.id = e.project_id
     JOIN jobsets j ON j.id = e.jobset_id
     WHERE e.project_id = ?
     ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
     LIMIT ?`,
    [projectId, limit],
  );
  return attachEvalSummaries(db, rows);
}

export async function listEvaluationsForJobsetPaginated(
  db: SqlDatabase,
  params: {
    jobsetId: string;
    limit: number;
    cursor: EvalCursor | null;
  },
): Promise<PaginatedEvaluations> {
  const sqlParams: SqlParam[] = [params.jobsetId];
  let cursorClause = "";
  if (params.cursor !== null) {
    cursorClause = "AND (e.created_at < ? OR (e.created_at = ? AND e.id < ?))";
    sqlParams.push(params.cursor.createdAt, params.cursor.createdAt, params.cursor.id);
  }
  sqlParams.push(params.limit + 1);
  const rows = await db.all<EvaluationJoinedRow>(
    `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, j.name AS jobset_name
     FROM evaluations e
     JOIN projects p ON p.id = e.project_id
     JOIN jobsets j ON j.id = e.jobset_id
     WHERE e.jobset_id = ? ${cursorClause}
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT ?`,
    sqlParams,
  );
  const hasMore = rows.length > params.limit;
  const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
  const items = await attachEvalSummaries(db, pageRows);
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow !== undefined
      ? encodeEvalCursor({ createdAt: lastRow.created_at, id: lastRow.id })
      : null;
  return { items, nextCursor };
}

export interface EvalBuildRef {
  id: string;
  isCached: boolean;
  hydraId: number | null;
}

export async function loadBuildRefsForEvalIds(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, EvalBuildRef[]>> {
  const result = new Map<string, EvalBuildRef[]>();
  if (evaluationIds.length === 0) {
    return result;
  }
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batch = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<{
      id: string;
      evaluation_id: string;
      is_cached: number;
      hydra_id: number | null;
    }>(
      `SELECT id, evaluation_id, is_cached, hydra_id
       FROM builds
       WHERE evaluation_id IN (${placeholders})
       ORDER BY attr_path ASC, system ASC`,
      [...batch],
    );
    for (const row of rows) {
      let list = result.get(row.evaluation_id);
      if (!list) {
        list = [];
        result.set(row.evaluation_id, list);
      }
      list.push({ id: row.id, isCached: row.is_cached === 1, hydraId: row.hydra_id });
    }
  }
  return result;
}

export async function loadEvaluationDetail(
  db: SqlDatabase,
  evaluationId: string,
): Promise<EvaluationDetail | null> {
  const evalRow = await db.first<EvaluationRow>(
    `SELECT ${evaluationDetailColumns} FROM evaluations e WHERE e.id = ?`,
    [evaluationId],
  );
  if (!evalRow) {
    return null;
  }
  const evaluation = mapEvaluation(evalRow);
  const [projectRow, jobsetRow, bindings, builds, previousEvalRow, attemptCountRows] =
    await Promise.all([
      db.first<ProjectRow>("SELECT * FROM projects WHERE id = ?", [evaluation.projectId]),
      db.first<JobsetRow>("SELECT * FROM jobsets WHERE id = ?", [evaluation.jobsetId]),
      listEvalBindings(db, evaluation.id),
      listBuildsForEvaluation(db, evaluation.id),
      db.first<EvaluationRow>(
        `SELECT ${evaluationDetailColumns} FROM evaluations e
         WHERE e.jobset_id = ?
           AND (e.created_at < ? OR (e.created_at = ? AND (e.run_seq < ? OR (e.run_seq = ? AND e.id < ?))))
         ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
         LIMIT 1`,
        [
          evaluation.jobsetId,
          evaluation.createdAt,
          evaluation.createdAt,
          evaluation.runSeq,
          evaluation.runSeq,
          evaluation.id,
        ],
      ),
      db.all<{ build_id: string; count: number }>(
        `SELECT a.build_id, COUNT(*) AS count
         FROM attempts a
         JOIN builds b ON b.id = a.build_id
         WHERE b.evaluation_id = ?
         GROUP BY a.build_id`,
        [evaluation.id],
      ),
    ]);
  if (!projectRow || !jobsetRow) {
    return null;
  }
  const previousEvaluation = previousEvalRow ? mapEvaluation(previousEvalRow) : null;
  const previousBuilds = previousEvaluation
    ? await listBuildsForEvaluation(db, previousEvaluation.id)
    : null;
  const attemptCountsByBuild = new Map(attemptCountRows.map((row) => [row.build_id, row.count]));

  return {
    evaluation,
    project: mapProject(projectRow),
    jobset: mapJobset(jobsetRow),
    bindings,
    builds,
    previousEvaluation,
    previousBuilds,
    attemptCountsByBuild,
  };
}

async function readBoundedLogChunks(
  db: SqlDatabase,
  params: {
    buildId: string;
    maxChunks: number;
    maxBytes: number;
  },
): Promise<{ logChunks: LogChunkRecord[]; logsTruncated: boolean }> {
  const logChunks: LogChunkRecord[] = [];
  let logsTruncated = false;
  let afterId = 0;
  let totalBytes = 0;
  while (logChunks.length < params.maxChunks && totalBytes < params.maxBytes) {
    const remaining = params.maxChunks - logChunks.length;
    const batchLimit = Math.min(logBatchSize, remaining);
    const batch = await readLogChunks(db, {
      buildId: params.buildId,
      afterId,
      limit: batchLimit + 1,
    });
    const hasMore = batch.length > batchLimit;
    const slice = hasMore ? batch.slice(0, batchLimit) : batch;
    for (const chunk of slice) {
      if (logChunks.length > 0 && totalBytes + chunk.byteLength > params.maxBytes) {
        logsTruncated = true;
        break;
      }
      logChunks.push(chunk);
      totalBytes += chunk.byteLength;
      afterId = chunk.id;
    }
    if (logsTruncated || !hasMore) {
      break;
    }
    if (logChunks.length >= params.maxChunks || totalBytes >= params.maxBytes) {
      logsTruncated = true;
      break;
    }
  }
  return { logChunks, logsTruncated };
}

export async function loadBuildDetail(
  db: SqlDatabase,
  buildId: string,
  logChunkLimit: number,
  loadAllLogs = false,
  includeExtras = true,
): Promise<BuildDetail | null> {
  const buildRow = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [buildId]);
  if (!buildRow) {
    return null;
  }
  const [outputRows, evalRow, projectRow, jobsetRow, attempts, resourceLedger] = await Promise.all([
    db.all<BuildOutputRow>("SELECT * FROM build_outputs WHERE build_id = ? ORDER BY name ASC", [
      buildRow.id,
    ]),
    db.first<EvaluationRow>(
      `SELECT ${evaluationSummaryColumns} FROM evaluations e WHERE e.id = ?`,
      [buildRow.evaluation_id],
    ),
    db.first<ProjectRow>("SELECT * FROM projects WHERE id = ?", [buildRow.project_id]),
    db.first<JobsetRow>("SELECT * FROM jobsets WHERE id = ?", [buildRow.jobset_id]),
    listAttemptsForBuild(db, buildRow.id),
    includeExtras
      ? getResourceLedgerEntry(db, buildRow.project_id, buildRow.attr_path, buildRow.system)
      : Promise.resolve(null),
  ]);
  if (!evalRow || !projectRow || !jobsetRow) {
    return null;
  }
  const { logChunks, logsTruncated } = includeExtras
    ? await readBoundedLogChunks(db, {
        buildId: buildRow.id,
        maxChunks: loadAllLogs ? maxAllLogChunks : logChunkLimit,
        maxBytes: maxAllLogBytes,
      })
    : { logChunks: [], logsTruncated: false };
  return {
    build: mapBuild(buildRow, outputRows.map(mapBuildOutput)),
    evaluation: mapEvaluation(evalRow),
    project: mapProject(projectRow),
    jobset: mapJobset(jobsetRow),
    attempts,
    resourceLedger,
    logChunks,
    logsTruncated,
    logsExpanded: loadAllLogs,
  };
}

export async function findLatestJobBuild(
  db: SqlDatabase,
  params: {
    projectId: string;
    jobsetId: string;
    jobAttrPath: string;
    finishedOnly: boolean;
    system?: string;
  },
): Promise<{ build: Build; attempts: Attempt[]; evaluationHydraId: number | null } | null> {
  const statusFilter = params.finishedOnly
    ? `AND b.status IN (${terminalBuildStatuses.map(() => "?").join(", ")})`
    : "";
  const systemFilter = params.system !== undefined ? "AND b.system = ?" : "";
  const sqlParams: SqlParam[] = [params.projectId, params.jobsetId, params.jobAttrPath];
  if (params.finishedOnly) {
    sqlParams.push(...terminalBuildStatuses);
  }
  if (params.system !== undefined) {
    sqlParams.push(params.system);
  }
  const row = await db.first<BuildRow & { evaluation_hydra_id: number | null }>(
    `SELECT b.*, e.hydra_id AS evaluation_hydra_id
     FROM builds b
     JOIN evaluations e ON e.id = b.evaluation_id
     WHERE b.project_id = ? AND b.jobset_id = ? AND b.attr_path = ?
       ${statusFilter}
       ${systemFilter}
     ORDER BY e.created_at DESC, e.run_seq DESC, b.created_at DESC
     LIMIT 1`,
    sqlParams,
  );
  if (!row) {
    return null;
  }
  const [outputRows, attempts] = await Promise.all([
    db.all<BuildOutputRow>("SELECT * FROM build_outputs WHERE build_id = ? ORDER BY name ASC", [
      row.id,
    ]),
    listAttemptsForBuild(db, row.id),
  ]);
  return {
    build: mapBuild(row, outputRows.map(mapBuildOutput)),
    attempts,
    evaluationHydraId: row.evaluation_hydra_id,
  };
}

export async function loadJobsetMatrix(
  db: SqlDatabase,
  params: {
    jobsetId: string;
    evalLimit?: number;
    rowLimit?: number;
    filter?: JobFilterParams;
  },
): Promise<JobsetMatrix> {
  const evalLimit = Math.min(
    Math.max(params.evalLimit ?? defaultMatrixEvalLimit, 1),
    maxMatrixEvalLimit,
  );
  const rowLimit = params.rowLimit ?? defaultMatrixRowLimit;
  const evalRows = await db.all<EvaluationRow>(
    `SELECT ${evaluationSummaryColumns}
     FROM evaluations e
     WHERE e.jobset_id = ?
     ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
     LIMIT ?`,
    [params.jobsetId, evalLimit],
  );
  const evaluations = evalRows.map(mapEvaluation);
  if (evaluations.length === 0) {
    return {
      evaluations: [],
      rows: [],
      availableSystems: [],
      totalMatchedRows: 0,
      totalUnfilteredRows: 0,
      truncated: false,
      evalLimit,
      rowLimit,
    };
  }

  const evalIds = evaluations.map((evaluation) => evaluation.id);
  const evalPlaceholders = evalIds.map(() => "?").join(", ");
  const systemRows = await db.all<{ system: string }>(
    `SELECT DISTINCT system
     FROM builds
     WHERE evaluation_id IN (${evalPlaceholders})
     ORDER BY system ASC`,
    evalIds,
  );
  const availableSystems = systemRows.map((row) => row.system);
  if (availableSystems.length === 0) {
    return {
      evaluations,
      rows: [],
      availableSystems,
      totalMatchedRows: 0,
      totalUnfilteredRows: 0,
      truncated: false,
      evalLimit,
      rowLimit,
    };
  }

  const filter = params.filter;
  const whereClauses = [`b.evaluation_id IN (${evalPlaceholders})`];
  const whereParams: SqlParam[] = [...evalIds];
  if (filter && filter.q.length > 0) {
    // Use instr() instead of LIKE so long job filters never hit D1's 50-byte LIKE pattern limit
    whereClauses.push("instr(LOWER(b.attr_path), ?) > 0");
    whereParams.push(filter.q.toLowerCase());
  }
  if (filter && filter.system.length > 0) {
    whereClauses.push("b.system = ?");
    whereParams.push(filter.system);
  }
  const hasFilter =
    filter !== undefined &&
    (filter.q.length > 0 || filter.system.length > 0 || filter.status !== "all");

  // Push filter matching and rowLimit into SQL so large jobsets never materialize every build across 10 evals
  let matchedPairsSql: string;
  if (filter?.status === "failing") {
    matchedPairsSql = `
      WITH ranked AS (
        SELECT b.attr_path, b.system, b.status,
               ROW_NUMBER() OVER (
                 PARTITION BY b.attr_path, b.system
                 ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
               ) AS rn
        FROM builds b
        JOIN evaluations e ON e.id = b.evaluation_id
        WHERE ${whereClauses.join(" AND ")}
      )
      SELECT attr_path, system
      FROM ranked
      WHERE rn = 1 AND status IN ('failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`;
  } else if (filter?.status === "uncached") {
    matchedPairsSql = `
      WITH ranked AS (
        SELECT b.attr_path, b.system, b.status, b.is_cached,
               ROW_NUMBER() OVER (
                 PARTITION BY b.attr_path, b.system
                 ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
               ) AS rn
        FROM builds b
        JOIN evaluations e ON e.id = b.evaluation_id
        WHERE ${whereClauses.join(" AND ")}
      )
      SELECT attr_path, system
      FROM ranked
      WHERE rn = 1 AND is_cached = 0 AND status <> 'cached'`;
  } else if (filter?.status === "changed") {
    matchedPairsSql = `
      WITH bucketed AS (
        SELECT b.attr_path, b.system,
               CASE
                 WHEN b.status IN ('succeeded', 'cached') THEN 'passing'
                 WHEN b.status = 'cancelled' THEN 'cancelled'
                 WHEN b.status IN ('failed_build', 'dependency_failed', 'aborted_infra') THEN 'failing'
                 ELSE 'active'
               END AS bucket
        FROM builds b
        WHERE ${whereClauses.join(" AND ")}
      )
      SELECT attr_path, system
      FROM bucketed
      GROUP BY attr_path, system
      HAVING COUNT(DISTINCT bucket) > 1`;
  } else {
    matchedPairsSql = `
      SELECT b.attr_path, b.system
      FROM builds b
      WHERE ${whereClauses.join(" AND ")}
      GROUP BY b.attr_path, b.system`;
  }

  const [matchedCountRow, pagePairs, unfilteredCountRow] = await Promise.all([
    db.first<{ count: number }>(`SELECT COUNT(*) AS count FROM (${matchedPairsSql})`, whereParams),
    db.all<{ attr_path: string; system: string }>(
      `${matchedPairsSql} ORDER BY attr_path ASC, system ASC LIMIT ?`,
      [...whereParams, rowLimit],
    ),
    hasFilter
      ? db.first<{ count: number }>(
          `SELECT COUNT(*) AS count FROM (
             SELECT 1 FROM builds WHERE evaluation_id IN (${evalPlaceholders}) GROUP BY attr_path, system
           )`,
          evalIds,
        )
      : Promise.resolve(null),
  ]);

  const totalMatchedRows = Number(matchedCountRow?.count ?? 0);
  const totalUnfilteredRows = hasFilter ? Number(unfilteredCountRow?.count ?? 0) : totalMatchedRows;
  if (pagePairs.length === 0) {
    return {
      evaluations,
      rows: [],
      availableSystems,
      totalMatchedRows,
      totalUnfilteredRows,
      truncated: totalMatchedRows > 0,
      evalLimit,
      rowLimit,
    };
  }

  const rowMap = new Map<string, JobsetMatrixRow>();
  for (const pair of pagePairs) {
    rowMap.set(`${pair.system}\0${pair.attr_path}`, {
      attrPath: pair.attr_path,
      system: pair.system,
      cellsByEvalId: new Map(),
    });
  }

  for (let offset = 0; offset < pagePairs.length; offset += matrixPairBatchSize) {
    const batch = pagePairs.slice(offset, offset + matrixPairBatchSize);
    const pairClause = batch.map(() => "(attr_path = ? AND system = ?)").join(" OR ");
    const pairParams: SqlParam[] = [...evalIds];
    for (const pair of batch) {
      pairParams.push(pair.attr_path, pair.system);
    }
    const buildRows = await db.all<{
      id: string;
      evaluation_id: string;
      attr_path: string;
      system: string;
      status: BuildStatus;
      is_cached: number;
      hydra_id: number | null;
    }>(
      `SELECT id, evaluation_id, attr_path, system, status, is_cached, hydra_id
       FROM builds
       WHERE evaluation_id IN (${evalPlaceholders}) AND (${pairClause})`,
      pairParams,
    );
    for (const build of buildRows) {
      const matrixRow = rowMap.get(`${build.system}\0${build.attr_path}`);
      matrixRow?.cellsByEvalId.set(build.evaluation_id, {
        buildId: build.id,
        status: build.status,
        isCached: build.is_cached === 1,
        hydraId: build.hydra_id,
      });
    }
  }

  return {
    evaluations,
    rows: [...rowMap.values()],
    availableSystems,
    totalMatchedRows,
    totalUnfilteredRows,
    truncated: totalMatchedRows > rowLimit,
    evalLimit,
    rowLimit,
  };
}

async function attachOutputsAndAttempts(
  db: SqlDatabase,
  rows: readonly BuildRow[],
): Promise<{
  outputsByBuild: Map<string, BuildOutput[]>;
  attemptsByBuild: Map<string, Attempt[]>;
}> {
  const outputsByBuild = new Map<string, BuildOutput[]>();
  const attemptsByBuild = new Map<string, Attempt[]>();
  if (rows.length === 0) {
    return { outputsByBuild, attemptsByBuild };
  }
  interface AttemptJoinedRow {
    id: string;
    build_id: string;
    attempt_no: number;
    provider_id: string | null;
    runner_name: string | null;
    external_run_id: string | null;
    status: AttemptStatus;
    failure_kind: FailureKind | null;
    failure_message: string | null;
    exit_code: number | null;
    memory_mb_hint: number | null;
    disk_gb_hint: number | null;
    started_at: number;
    last_heartbeat_at: number | null;
    finished_at: number | null;
    created_at: number;
  }
  for (let offset = 0; offset < rows.length; offset += maxInClauseParams) {
    const batch = rows.slice(offset, offset + maxInClauseParams);
    const ids = batch.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    const [outputRows, attemptRows] = await Promise.all([
      db.all<BuildOutputRow>(
        `SELECT * FROM build_outputs WHERE build_id IN (${placeholders}) ORDER BY name ASC`,
        ids,
      ),
      db.all<AttemptJoinedRow>(
        `SELECT * FROM attempts WHERE build_id IN (${placeholders}) ORDER BY attempt_no ASC`,
        ids,
      ),
    ]);
    for (const row of outputRows) {
      let list = outputsByBuild.get(row.build_id);
      if (!list) {
        list = [];
        outputsByBuild.set(row.build_id, list);
      }
      list.push(mapBuildOutput(row));
    }
    for (const row of attemptRows) {
      let list = attemptsByBuild.get(row.build_id);
      if (!list) {
        list = [];
        attemptsByBuild.set(row.build_id, list);
      }
      list.push({
        id: row.id,
        buildId: row.build_id,
        attemptNo: row.attempt_no,
        providerId: row.provider_id,
        runnerName: row.runner_name,
        externalRunId: row.external_run_id,
        status: row.status,
        failureKind: row.failure_kind,
        failureMessage: row.failure_message,
        exitCode: row.exit_code,
        memoryMbHint: row.memory_mb_hint,
        diskGbHint: row.disk_gb_hint,
        startedAt: row.started_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        finishedAt: row.finished_at,
        createdAt: row.created_at,
      });
    }
  }
  return { outputsByBuild, attemptsByBuild };
}

export async function loadJobHistory(
  db: SqlDatabase,
  params: {
    projectId: string;
    jobsetId: string;
    jobAttrPath: string;
    system?: string;
    limit?: number;
  },
): Promise<JobHistoryDetail> {
  const limit = params.limit ?? defaultJobHistoryLimit;
  const systemRows = await db.all<{ system: string }>(
    `SELECT DISTINCT system
     FROM builds
     WHERE project_id = ? AND jobset_id = ? AND attr_path = ?
     ORDER BY system ASC`,
    [params.projectId, params.jobsetId, params.jobAttrPath],
  );
  const availableSystems = systemRows.map((row) => row.system);
  if (availableSystems.length === 0) {
    return { availableSystems, latest: null, latestFinished: null, history: [] };
  }

  const sqlParams: SqlParam[] = [params.projectId, params.jobsetId, params.jobAttrPath];
  const systemFilter = params.system !== undefined ? "AND b.system = ?" : "";
  if (params.system !== undefined) {
    sqlParams.push(params.system);
  }
  sqlParams.push(limit);

  type JoinedHistoryRow = BuildRow & {
    eval_commit_sha: string;
    eval_run_seq: number;
    eval_git_ref: string | null;
    eval_flake_ref: string | null;
    eval_hydra_id: number | null;
    eval_status: EvaluationStatus;
    eval_trust_tier: TrustTier;
    eval_error: string | null;
    eval_started_at: number;
    eval_finished_at: number | null;
    eval_created_at: number;
  };
  const rows = await db.all<JoinedHistoryRow>(
    `SELECT b.*,
            e.commit_sha AS eval_commit_sha,
            e.run_seq AS eval_run_seq,
            e.git_ref AS eval_git_ref,
            e.flake_ref AS eval_flake_ref,
            e.hydra_id AS eval_hydra_id,
            e.status AS eval_status,
            e.trust_tier AS eval_trust_tier,
            e.eval_error AS eval_error,
            e.started_at AS eval_started_at,
            e.finished_at AS eval_finished_at,
            e.created_at AS eval_created_at
     FROM builds b
     JOIN evaluations e ON e.id = b.evaluation_id
     WHERE b.project_id = ? AND b.jobset_id = ? AND b.attr_path = ?
       ${systemFilter}
     ORDER BY e.created_at DESC, e.run_seq DESC, b.created_at DESC, b.system ASC
     LIMIT ?`,
    sqlParams,
  );
  const { outputsByBuild, attemptsByBuild } = await attachOutputsAndAttempts(db, rows);
  const history: JobHistoryEntry[] = rows.map((row) => ({
    build: mapBuild(row, outputsByBuild.get(row.id) ?? []),
    attempts: attemptsByBuild.get(row.id) ?? [],
    evaluation: {
      id: row.evaluation_id,
      projectId: row.project_id,
      jobsetId: row.jobset_id,
      commitSha: row.eval_commit_sha,
      runSeq: row.eval_run_seq,
      gitRef: row.eval_git_ref,
      flakeRef: row.eval_flake_ref,
      hydraId: row.eval_hydra_id,
      status: row.eval_status,
      trustTier: row.eval_trust_tier,
      evalError: row.eval_error,
      startedAt: row.eval_started_at,
      finishedAt: row.eval_finished_at,
      createdAt: row.eval_created_at,
    },
  }));
  const latest = history[0] ?? null;
  const terminalSet = new Set<BuildStatus>(terminalBuildStatuses);
  let latestFinished = history.find((entry) => terminalSet.has(entry.build.status)) ?? null;
  if (latestFinished === null && history.length === limit) {
    const found = await findLatestJobBuild(db, {
      projectId: params.projectId,
      jobsetId: params.jobsetId,
      jobAttrPath: params.jobAttrPath,
      finishedOnly: true,
      system: params.system,
    });
    if (found) {
      const evalRow = await db.first<EvaluationRow>(
        `SELECT ${evaluationSummaryColumns} FROM evaluations e WHERE e.id = ?`,
        [found.build.evaluationId],
      );
      if (evalRow) {
        latestFinished = {
          build: found.build,
          attempts: found.attempts,
          evaluation: mapEvaluation(evalRow),
        };
      }
    }
  }
  return { availableSystems, latest, latestFinished, history };
}

export async function loadPublicBuildForLogs(
  db: SqlDatabase,
  buildId: string,
): Promise<{ id: string } | null> {
  const row = await db.first<{ id: string; visibility: Visibility }>(
    `SELECT b.id, p.visibility
     FROM builds b
     JOIN projects p ON p.id = b.project_id
     WHERE b.id = ?`,
    [buildId],
  );
  if (!row || row.visibility !== "public") {
    return null;
  }
  return { id: row.id };
}

export async function loadLatestFinishedBuilds(
  db: SqlDatabase,
  params: {
    limit: number;
    projectSlug?: string;
    jobsetName?: string;
    jobAttrPath?: string;
    system?: string;
  },
): Promise<LatestFinishedBuildItem[]> {
  const clauses = [
    "p.visibility = 'public'",
    `b.status IN (${terminalBuildStatuses.map(() => "?").join(", ")})`,
  ];
  const sqlParams: SqlParam[] = [...terminalBuildStatuses];
  if (params.projectSlug !== undefined) {
    clauses.push("p.slug = ?");
    sqlParams.push(params.projectSlug);
  }
  if (params.jobsetName !== undefined) {
    clauses.push("j.name = ?");
    sqlParams.push(params.jobsetName);
  }
  if (params.jobAttrPath !== undefined) {
    clauses.push("b.attr_path = ?");
    sqlParams.push(params.jobAttrPath);
  }
  if (params.system !== undefined) {
    clauses.push("b.system = ?");
    sqlParams.push(params.system);
  }
  sqlParams.push(params.limit);

  type JoinedBuildRow = BuildRow & {
    evaluation_hydra_id: number | null;
    project_slug: string;
    project_display_name: string;
    project_description: string;
    project_forge: ForgeKind;
    project_repo_url: string;
    project_default_branch: string;
    project_visibility: Visibility;
    project_enabled: number;
    project_created_at: number;
    project_updated_at: number;
    jobset_name: string;
    jobset_description: string;
    jobset_branch: string | null;
    jobset_flake_ref: string | null;
    jobset_enabled: number;
    jobset_hidden: number;
    jobset_check_interval_sec: number;
    jobset_scheduling_shares: number;
    jobset_keep_nr: number;
    jobset_created_at: number;
    jobset_updated_at: number;
  };

  const rows = await db.all<JoinedBuildRow>(
    `SELECT b.*,
            e.hydra_id AS evaluation_hydra_id,
            p.slug AS project_slug,
            p.display_name AS project_display_name,
            p.description AS project_description,
            p.forge AS project_forge,
            p.repo_url AS project_repo_url,
            p.default_branch AS project_default_branch,
            p.visibility AS project_visibility,
            p.enabled AS project_enabled,
            p.created_at AS project_created_at,
            p.updated_at AS project_updated_at,
            j.name AS jobset_name,
            j.description AS jobset_description,
            j.branch AS jobset_branch,
            j.flake_ref AS jobset_flake_ref,
            j.enabled AS jobset_enabled,
            j.hidden AS jobset_hidden,
            j.check_interval_sec AS jobset_check_interval_sec,
            j.scheduling_shares AS jobset_scheduling_shares,
            j.keep_nr AS jobset_keep_nr,
            j.created_at AS jobset_created_at,
            j.updated_at AS jobset_updated_at
     FROM builds b
     JOIN projects p ON p.id = b.project_id
     JOIN jobsets j ON j.id = b.jobset_id
     JOIN evaluations e ON e.id = b.evaluation_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY COALESCE(b.finished_at, b.updated_at) DESC, b.created_at DESC, b.id DESC
     LIMIT ?`,
    sqlParams,
  );
  const { outputsByBuild, attemptsByBuild } = await attachOutputsAndAttempts(db, rows);
  return rows.map((row) => ({
    build: mapBuild(row, outputsByBuild.get(row.id) ?? []),
    project: {
      id: row.project_id,
      slug: row.project_slug,
      displayName: row.project_display_name,
      description: row.project_description,
      forge: row.project_forge,
      repoUrl: row.project_repo_url,
      defaultBranch: row.project_default_branch,
      visibility: row.project_visibility,
      enabled: row.project_enabled === 1,
      createdAt: row.project_created_at,
      updatedAt: row.project_updated_at,
    },
    jobset: {
      id: row.jobset_id,
      projectId: row.project_id,
      name: row.jobset_name,
      description: row.jobset_description,
      branch: row.jobset_branch,
      flakeRef: row.jobset_flake_ref,
      enabled: row.jobset_enabled === 1,
      hidden: row.jobset_hidden === 1,
      checkIntervalSec: row.jobset_check_interval_sec,
      schedulingShares: row.jobset_scheduling_shares,
      keepNr: row.jobset_keep_nr,
      createdAt: row.jobset_created_at,
      updatedAt: row.jobset_updated_at,
    },
    attempts: attemptsByBuild.get(row.id) ?? [],
    evaluationHydraId: row.evaluation_hydra_id,
  }));
}

export async function loadJobShieldStatus(
  db: SqlDatabase,
  params: {
    projectId: string;
    jobsetId: string;
    jobAttrPath: string;
    system?: string;
  },
): Promise<ShieldStatus> {
  const systemFilter = params.system !== undefined ? "AND b.system = ?" : "";
  const sqlParams: SqlParam[] = [params.projectId, params.jobsetId, params.jobAttrPath];
  if (params.system !== undefined) {
    sqlParams.push(params.system);
  }
  const row = await db.first<{ status: BuildStatus }>(
    `SELECT b.status
     FROM builds b
     JOIN evaluations e ON e.id = b.evaluation_id
     WHERE b.project_id = ? AND b.jobset_id = ? AND b.attr_path = ?
       ${systemFilter}
     ORDER BY e.created_at DESC, e.run_seq DESC, b.created_at DESC
     LIMIT 1`,
    sqlParams,
  );
  if (!row) {
    return "unknown";
  }
  if (isPassingBuildStatus(row.status)) {
    return "passing";
  }
  if (isFailingBuildStatus(row.status)) {
    return "failing";
  }
  return "running";
}

export async function loadJobsetShieldStatus(
  db: SqlDatabase,
  jobsetId: string,
): Promise<ShieldStatus> {
  const evalRow = await db.first<{ id: string; status: EvaluationStatus }>(
    `SELECT e.id, e.status
     FROM evaluations e
     WHERE e.jobset_id = ?
     ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
     LIMIT 1`,
    [jobsetId],
  );
  if (!evalRow) {
    return "unknown";
  }
  if (evalRow.status === "pending" || evalRow.status === "running") {
    return "running";
  }
  if (evalRow.status === "failed" || evalRow.status === "cancelled") {
    return "failing";
  }
  const counts = (await loadBuildCountsByEvalIds(db, [evalRow.id])).get(evalRow.id);
  if (!counts || counts.total === 0) {
    return "unknown";
  }
  if (counts.failed > 0) {
    return "failing";
  }
  if (counts.running > 0 || counts.queued > 0 || counts.blocked > 0) {
    return "running";
  }
  return "passing";
}
