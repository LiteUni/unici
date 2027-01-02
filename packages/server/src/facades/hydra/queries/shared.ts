import {
  isAsciiDigits,
  type Attempt,
  type BuildOutput,
  type BuildStatus,
  type Evaluation,
} from "@unici/shared";
import type { SqlDatabase } from "../../../db/database.ts";
import {
  mapAttempt,
  mapBuildOutput,
  mapEvaluation,
  type AttemptRow,
  type BuildOutputRow,
  type BuildRow,
  type EvaluationRow,
} from "../../../db/mappers.ts";

export const evaluationSummaryColumns =
  "e.id, e.project_id, e.jobset_id, e.commit_sha, e.run_seq, e.git_ref, e.flake_ref, e.hydra_id, e.status, e.trust_tier, e.eval_error, e.started_at, e.finished_at, e.created_at";
export const evaluationDetailColumns = `${evaluationSummaryColumns}, e.flake_lock`;
export const maxAllLogChunks = 2000;
export const maxAllLogBytes = 4 * 1024 * 1024;
// Cap per-query chunk counts because attemptComplete allows 1 MiB chunks and D1 caps results at 50 MB
export const logBatchSize = 25;
export const maxInClauseParams = 80;
export const defaultMatrixEvalLimit = 10;
export const maxMatrixEvalLimit = 20;
export const matrixPairBatchSize = 35;
export const defaultMatrixRowLimit = 200;
export const defaultJobHistoryLimit = 50;

export interface EvaluationJoinedRow extends EvaluationRow {
  project_slug: string;
  jobset_name: string;
}

export interface ActiveAttemptJoinedRow extends AttemptRow {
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

export interface EvalBuildRef {
  id: string;
  isCached: boolean;
  hydraId: number | null;
}

export type BuildFilterStatus = "all" | "failing" | "changed" | "uncached";

export interface JobFilterParams {
  q: string;
  system: string;
  status: BuildFilterStatus;
}

export type ShieldStatus = "passing" | "failing" | "running" | "unknown";

export function emptyEvalBuildCounts(): EvalBuildCounts {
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

export function mapActiveAttemptRow(row: ActiveAttemptJoinedRow): ActiveAttemptItem {
  return {
    attempt: mapAttempt(row),
    attrPath: row.attr_path,
    system: row.system,
    projectSlug: row.project_slug,
    jobsetName: row.jobset_name,
  };
}

export function addBuildStatusCount(
  counts: EvalBuildCounts,
  status: BuildStatus,
  delta: number,
): void {
  counts.total += delta;
  switch (status) {
    case "cached":
      counts.cached += delta;
      break;
    case "succeeded":
      counts.succeeded += delta;
      break;
    case "running":
      counts.running += delta;
      break;
    case "queued":
      counts.queued += delta;
      break;
    case "blocked":
      counts.blocked += delta;
      break;
    case "failed_build":
    case "dependency_failed":
    case "aborted_infra":
    case "cancelled":
      counts.failed += delta;
      break;
  }
}

export async function loadBuildCountsByEvalIds(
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
      addBuildStatusCount(counts, row.status, row.count);
    }
  }
  return map;
}

export async function attachEvalSummaries(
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

export async function attachOutputsAndAttempts(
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
  for (let offset = 0; offset < rows.length; offset += maxInClauseParams) {
    const batch = rows.slice(offset, offset + maxInClauseParams);
    const ids = batch.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    const [outputRows, attemptRows] = await Promise.all([
      db.all<BuildOutputRow>(
        `SELECT * FROM build_outputs WHERE build_id IN (${placeholders}) ORDER BY name ASC`,
        ids,
      ),
      db.all<AttemptRow>(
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
      list.push(mapAttempt(row));
    }
  }
  return { outputsByBuild, attemptsByBuild };
}
