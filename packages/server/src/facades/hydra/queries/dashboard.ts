import type { BuildStatus, Project } from "@unici/shared";
import type { SqlDatabase } from "../../../db/database.ts";
import { mapEvaluation, mapProject, type ProjectRow } from "../../../db/mappers.ts";
import type { JobsetEvalCounts } from "../diff.ts";
import {
  attachEvalSummaries,
  emptyEvalBuildCounts,
  evaluationSummaryColumns,
  loadBuildCountsByEvalIds,
  mapActiveAttemptRow,
  type ActiveAttemptItem,
  type ActiveAttemptJoinedRow,
  type EvaluationJoinedRow,
  type EvaluationSummary,
} from "./shared.ts";

export interface DashboardProjectRow {
  project: Project;
  jobsetCount: number;
  latestEvaluation: EvaluationSummary | null;
}

export async function loadActiveAttempts(
  db: SqlDatabase,
  limit = 20,
): Promise<ActiveAttemptItem[]> {
  const rows = await db.all<ActiveAttemptJoinedRow>(
    `SELECT a.*, b.attr_path, b.system, p.slug AS project_slug, j.name AS jobset_name
     FROM attempts a
     JOIN builds b ON b.id = a.build_id
     JOIN projects p ON p.id = b.project_id
     JOIN jobsets j ON j.id = b.jobset_id
     WHERE a.status IN ('dispatched', 'running') AND p.visibility = 'public'
     ORDER BY a.attempt_no DESC, a.started_at DESC
     LIMIT ?`,
    [limit],
  );
  return rows.map(mapActiveAttemptRow);
}

export async function loadDashboardData(db: SqlDatabase): Promise<{
  projects: DashboardProjectRow[];
  recentEvaluations: EvaluationSummary[];
  activeAttempts: ActiveAttemptItem[];
  totalJobsets: number;
}> {
  const [projectRows, jobsetCountRows, recentEvalRows, activeAttempts] = await Promise.all([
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
    loadActiveAttempts(db, 20),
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
