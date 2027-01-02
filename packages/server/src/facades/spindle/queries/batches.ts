import type { AttemptStatus, EvalBinding, FailureKind } from "@unici/shared";
import type { SqlDatabase } from "../../../db/database.ts";
import { mapEvalBinding, type EvalBindingRow } from "../../../db/mappers.ts";
import {
  assignWorkflowsAndSteps,
  sanitizeWorkflowId,
  spindleCollapsedBuildThreshold,
  type SpindleWorkflowStatus,
  type SpindleWorkflowView,
  type WorkflowBuildAttemptItem,
  type WorkflowBuildItem,
  type WorkflowBuildOutputItem,
} from "../mapping.ts";
import { mapWorkflowBuildRow, maxInClauseParams, type WorkflowBuildRow } from "./records.ts";

const maxOutputsPerBatch = 320;
const maxOutputPagesPerBatch = 20;
const maxAttemptsPerBatch = 320;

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

interface CollapsedSystemBuildRow {
  evaluation_id: string;
  system: string;
  min_created_at: number;
  max_finished_at: number | null;
  unfinished_count: number;
  max_priority: number;
  failed_attr_path: string | null;
}

export async function listBuildOutputsBatch(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, WorkflowBuildOutputItem[]>> {
  const result = new Map<string, WorkflowBuildOutputItem[]>();
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batchIds = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    let lastBuildId: string | null = null;
    let lastName: string | null = null;
    for (let page = 0; page < maxOutputPagesPerBatch; page += 1) {
      const rows: BuildOutputLookupRow[] =
        lastBuildId === null || lastName === null
          ? await db.all<BuildOutputLookupRow>(
              `SELECT build_id, name, out_path
               FROM build_outputs
               WHERE build_id IN (${placeholders})
               ORDER BY build_id ASC, name ASC
               LIMIT ?`,
              [...batchIds, maxOutputsPerBatch],
            )
          : await db.all<BuildOutputLookupRow>(
              `SELECT build_id, name, out_path
               FROM build_outputs
               WHERE build_id IN (${placeholders})
                 AND (build_id > ? OR (build_id = ? AND name > ?))
               ORDER BY build_id ASC, name ASC
               LIMIT ?`,
              [...batchIds, lastBuildId, lastBuildId, lastName, maxOutputsPerBatch],
            );
      for (const row of rows) {
        const group = result.get(row.build_id) ?? [];
        group.push({ name: row.name, outPath: row.out_path });
        result.set(row.build_id, group);
      }
      if (rows.length < maxOutputsPerBatch) {
        break;
      }
      const lastRow = rows[rows.length - 1]!;
      lastBuildId = lastRow.build_id;
      lastName = lastRow.name;
    }
  }
  return result;
}

export async function listBuildAttemptsBatch(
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

export async function listLatestFailureSummaryBatch(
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

export async function listEvalBindingsBatch(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, EvalBinding[]>> {
  const result = new Map<string, EvalBinding[]>();
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batchIds = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<EvalBindingRow>(
      `SELECT * FROM eval_bindings WHERE evaluation_id IN (${placeholders}) ORDER BY created_at ASC`,
      batchIds,
    );
    for (const row of rows) {
      const existing = result.get(row.evaluation_id) ?? [];
      existing.push(mapEvalBinding(row));
      result.set(row.evaluation_id, existing);
    }
  }
  return result;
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

export async function listWorkflowViewsBatch(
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
