import type { BuildStatus, Evaluation } from "@unici/shared";
import type { SqlDatabase, SqlParam } from "../../../db/database.ts";
import { mapEvaluation, type EvaluationRow } from "../../../db/mappers.ts";
import {
  defaultMatrixEvalLimit,
  defaultMatrixRowLimit,
  evaluationSummaryColumns,
  matrixPairBatchSize,
  maxMatrixEvalLimit,
  type JobFilterParams,
} from "./shared.ts";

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

  const effectiveRowLimit = Math.max(rowLimit, 1);
  const [pagePairs, unfilteredCountRow] = await Promise.all([
    db.all<{ attr_path: string; system: string; total_matched_rows: number }>(
      `SELECT attr_path, system, COUNT(*) OVER () AS total_matched_rows
       FROM (${matchedPairsSql})
       ORDER BY attr_path ASC, system ASC
       LIMIT ?`,
      [...whereParams, effectiveRowLimit],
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

  const totalMatchedRows = Number(pagePairs[0]?.total_matched_rows ?? 0);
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
