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
import { terminalBuildStatuses } from "../../../shared/protocol.ts";
import type { JobsetEvalCounts } from "./diff.ts";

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
}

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
  for (let index = 0; index < timestampPart.length; index += 1) {
    const code = timestampPart.charCodeAt(index);
    if (code < 48 || code > 57) {
      return null;
    }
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
      `SELECT e.*, p.slug AS project_slug, j.name AS jobset_name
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

  // One indexed LIMIT 1 seek per public project avoids scanning the entire evaluations table
  const latestProjectEvalResults = await Promise.all(
    projectRows.map((project) =>
      db.first<EvaluationJoinedRow>(
        `SELECT e.*, p.slug AS project_slug, j.name AS jobset_name
         FROM evaluations e
         JOIN projects p ON p.id = e.project_id
         JOIN jobsets j ON j.id = e.jobset_id
         WHERE e.project_id = ?
         ORDER BY e.created_at DESC, e.run_seq DESC, e.id DESC
         LIMIT 1`,
        [project.id],
      ),
    ),
  );
  const latestProjectEvalRows = latestProjectEvalResults.filter(
    (row): row is EvaluationJoinedRow => row !== null,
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
    `SELECT e.*, p.slug AS project_slug, j.name AS jobset_name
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
    `SELECT e.*, p.slug AS project_slug, j.name AS jobset_name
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
    }>(
      `SELECT id, evaluation_id, is_cached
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
      list.push({ id: row.id, isCached: row.is_cached === 1 });
    }
  }
  return result;
}

export async function loadEvaluationDetail(
  db: SqlDatabase,
  evaluationId: string,
): Promise<EvaluationDetail | null> {
  const evalRow = await db.first<EvaluationRow>("SELECT * FROM evaluations WHERE id = ?", [
    evaluationId,
  ]);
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
        `SELECT * FROM evaluations
         WHERE jobset_id = ?
           AND (created_at < ? OR (created_at = ? AND (run_seq < ? OR (run_seq = ? AND id < ?))))
         ORDER BY created_at DESC, run_seq DESC, id DESC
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

export async function loadBuildDetail(
  db: SqlDatabase,
  buildId: string,
  logChunkLimit: number,
): Promise<BuildDetail | null> {
  const buildRow = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [buildId]);
  if (!buildRow) {
    return null;
  }
  const [outputRows, evalRow, projectRow, jobsetRow, attempts, resourceLedger, fetchedChunks] =
    await Promise.all([
      db.all<BuildOutputRow>("SELECT * FROM build_outputs WHERE build_id = ? ORDER BY name ASC", [
        buildRow.id,
      ]),
      db.first<EvaluationRow>("SELECT * FROM evaluations WHERE id = ?", [buildRow.evaluation_id]),
      db.first<ProjectRow>("SELECT * FROM projects WHERE id = ?", [buildRow.project_id]),
      db.first<JobsetRow>("SELECT * FROM jobsets WHERE id = ?", [buildRow.jobset_id]),
      listAttemptsForBuild(db, buildRow.id),
      getResourceLedgerEntry(db, buildRow.project_id, buildRow.attr_path, buildRow.system),
      readLogChunks(db, { buildId: buildRow.id, limit: logChunkLimit + 1 }),
    ]);
  if (!evalRow || !projectRow || !jobsetRow) {
    return null;
  }
  const logsTruncated = fetchedChunks.length > logChunkLimit;
  const logChunks = logsTruncated ? fetchedChunks.slice(0, logChunkLimit) : fetchedChunks;
  return {
    build: mapBuild(buildRow, outputRows.map(mapBuildOutput)),
    evaluation: mapEvaluation(evalRow),
    project: mapProject(projectRow),
    jobset: mapJobset(jobsetRow),
    attempts,
    resourceLedger,
    logChunks,
    logsTruncated,
  };
}

export async function findLatestJobBuild(
  db: SqlDatabase,
  params: {
    projectId: string;
    jobsetId: string;
    jobAttrPath: string;
    finishedOnly: boolean;
  },
): Promise<{ build: Build; attempts: Attempt[] } | null> {
  const statusFilter = params.finishedOnly
    ? `AND b.status IN (${terminalBuildStatuses.map(() => "?").join(", ")})`
    : "";
  const sqlParams: SqlParam[] = [params.projectId, params.jobsetId, params.jobAttrPath];
  if (params.finishedOnly) {
    sqlParams.push(...terminalBuildStatuses);
  }
  const row = await db.first<BuildRow>(
    `SELECT b.*
     FROM builds b
     JOIN evaluations e ON e.id = b.evaluation_id
     WHERE b.project_id = ? AND b.jobset_id = ? AND b.attr_path = ?
       ${statusFilter}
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
  };
}
