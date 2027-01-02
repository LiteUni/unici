import type { Build, EvalBinding, Evaluation, Jobset, Project } from "@unici/shared";
import type { SqlDatabase, SqlParam } from "../../../db/database.ts";
import {
  mapEvaluation,
  mapJobset,
  mapProject,
  type EvaluationRow,
  type JobsetRow,
  type ProjectRow,
} from "../../../db/mappers.ts";
import { listBuildsForEvaluation, listEvalBindings } from "../../../db/repository.ts";
import { diffFlakeLocks, parseFlakeLock, type FlakeLock, type FlakeLockDiff } from "../diff.ts";
import {
  attachEvalSummaries,
  encodeEvalCursor,
  evaluationDetailColumns,
  evaluationSummaryColumns,
  maxInClauseParams,
  type EvalBuildRef,
  type EvalCursor,
  type EvaluationJoinedRow,
  type PaginatedEvaluations,
} from "./shared.ts";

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

export async function loadPublicEvaluationExists(
  db: SqlDatabase,
  evaluationId: string,
): Promise<boolean> {
  const row = await db.first<{ visibility: string }>(
    `SELECT p.visibility
     FROM evaluations e
     JOIN projects p ON p.id = e.project_id
     WHERE e.id = ?`,
    [evaluationId],
  );
  return row?.visibility === "public";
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

export async function resolveEvaluationFlakeLocks(
  evaluation: Evaluation,
  previousEvaluation: Evaluation | null,
  loadFlakeLock?: (evaluation: Evaluation) => Promise<FlakeLock | string | null>,
): Promise<{ currentLock: FlakeLock | null; flakeLockDiff: FlakeLockDiff | null }> {
  const resolveSingle = (target: Evaluation): Promise<FlakeLock | string | null> =>
    target.flakeLock !== null && target.flakeLock !== undefined
      ? Promise.resolve(target.flakeLock)
      : loadFlakeLock
        ? loadFlakeLock(target)
        : Promise.resolve(null);
  const [currentRawLock, previousRawLock] = await Promise.all([
    resolveSingle(evaluation),
    previousEvaluation ? resolveSingle(previousEvaluation) : Promise.resolve(null),
  ]);
  const currentLock = parseFlakeLock(currentRawLock);
  const flakeLockDiff = previousEvaluation ? diffFlakeLocks(previousRawLock, currentLock) : null;
  return { currentLock, flakeLockDiff };
}
