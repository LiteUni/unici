import type { BuildStatus, Evaluation, Project } from "@unici/shared";
import type { SqlDatabase } from "../../../db/database.ts";
import {
  mapEvaluation,
  mapLogChunk,
  mapProject,
  type EvaluationRow,
  type LogChunkRecord,
  type LogChunkRow,
  type ProjectRow,
} from "../../../db/mappers.ts";
import type { WorkflowBuildItem } from "../mapping.ts";

// Explicitly omit flake_lock so list and detail queries never materialize large lock blobs
export const evaluationSelectColumns =
  "e.id, e.project_id, e.jobset_id, e.commit_sha, e.run_seq, e.git_ref, e.flake_ref, e.hydra_id, e.status, e.trust_tier, e.eval_error, e.started_at, e.finished_at, e.created_at";

// Bound eval_error in list queries so 250 evaluations with large errors stay well below D1's 50 MB result cap
export const evaluationListSelectColumns =
  "e.id, e.project_id, e.jobset_id, e.commit_sha, e.run_seq, e.git_ref, e.flake_ref, e.hydra_id, e.status, e.trust_tier, SUBSTR(e.eval_error, 1, 1024) AS eval_error, e.started_at, e.finished_at, e.created_at";

export const maxSecretsPerRepo = 100;
export const maxInClauseParams = 80;
export const logChunkPageSize = 32;
export const maxTotalBackfillChunks = 500;
export const maxTotalBackfillBytes = 2 * 1024 * 1024;

export interface WorkflowBuildRow {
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

interface SecretMetadataRow {
  secret_key: string;
  created_by: string;
  created_at: number;
}

export function mapWorkflowBuildRow(row: WorkflowBuildRow): WorkflowBuildItem {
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

export async function loadActiveCancellationTargets(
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

export async function cancelActivePipelineRecords(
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

export async function findEvaluationWithProject(
  db: SqlDatabase,
  pipelineId: string,
): Promise<{ evaluation: Evaluation; project: Project } | null> {
  const evalRow = await db.first<EvaluationRow>(
    `SELECT ${evaluationSelectColumns} FROM evaluations e WHERE e.id = ?`,
    [pipelineId],
  );
  if (!evalRow) {
    return null;
  }
  const projectRow = await db.first<ProjectRow>("SELECT * FROM projects WHERE id = ?", [
    evalRow.project_id,
  ]);
  if (!projectRow) {
    return null;
  }
  return { evaluation: mapEvaluation(evalRow), project: mapProject(projectRow) };
}

export async function readWorkflowBuildsForEvaluation(
  db: SqlDatabase,
  evaluationId: string,
  includeDetails = false,
): Promise<WorkflowBuildItem[]> {
  const columns = includeDetails
    ? "id, evaluation_id, attr_path, system, status, created_at, finished_at, drv_path, nix_name, is_cached"
    : "id, evaluation_id, attr_path, system, status, created_at, finished_at";
  const rows = await db.all<WorkflowBuildRow>(
    `SELECT ${columns} FROM builds
     WHERE evaluation_id = ?
     ORDER BY attr_path ASC, system ASC, id ASC`,
    [evaluationId],
  );
  return rows.map(mapWorkflowBuildRow);
}

export async function readPipelineLogChunkPages(
  db: SqlDatabase,
  params: {
    evaluationId: string;
    afterId: number;
    workflowFilters: readonly string[];
    matchedBuildIds: readonly string[];
    maxChunks: number;
    maxBytes: number;
  },
): Promise<{ chunks: LogChunkRecord[]; lastCursor: number }> {
  const chunks: LogChunkRecord[] = [];
  let totalBytes = 0;
  let cursor = params.afterId;

  while (chunks.length < params.maxChunks && totalBytes < params.maxBytes) {
    const remaining = Math.min(logChunkPageSize, params.maxChunks - chunks.length);
    let rows: LogChunkRow[];
    if (params.workflowFilters.length === 0) {
      rows = await db.all<LogChunkRow>(
        `SELECT l.* FROM log_chunks l
         JOIN builds b ON b.id = l.build_id
         WHERE b.evaluation_id = ? AND l.id > ?
         ORDER BY l.id ASC LIMIT ?`,
        [params.evaluationId, cursor, remaining],
      );
    } else if (params.matchedBuildIds.length <= maxInClauseParams) {
      const placeholders = params.matchedBuildIds.map(() => "?").join(", ");
      rows = await db.all<LogChunkRow>(
        `SELECT l.* FROM log_chunks l
         WHERE l.build_id IN (${placeholders}) AND l.id > ?
         ORDER BY l.id ASC LIMIT ?`,
        [...params.matchedBuildIds, cursor, remaining],
      );
    } else {
      const placeholders = params.workflowFilters.map(() => "?").join(", ");
      rows = await db.all<LogChunkRow>(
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
          params.evaluationId,
          cursor,
          ...params.workflowFilters,
          ...params.workflowFilters,
          ...params.workflowFilters,
          remaining,
        ],
      );
    }
    if (rows.length === 0) {
      break;
    }
    let hitBudget = false;
    for (const row of rows) {
      const record = mapLogChunk(row);
      if (chunks.length > 0 && totalBytes + record.byteLength > params.maxBytes) {
        hitBudget = true;
        break;
      }
      chunks.push(record);
      totalBytes += record.byteLength;
      cursor = record.id;
    }
    if (hitBudget || rows.length < remaining) {
      break;
    }
  }

  return { chunks, lastCursor: cursor };
}

export async function findLatestProjectCommitSha(
  db: SqlDatabase,
  projectId: string,
): Promise<string | null> {
  const latest = await db.first<{ commit_sha: string }>(
    "SELECT commit_sha FROM evaluations WHERE project_id = ? ORDER BY created_at DESC LIMIT 1",
    [projectId],
  );
  return latest?.commit_sha ?? null;
}

export async function listSpindleSecretMetadata(
  db: SqlDatabase,
  repoDid: string,
): Promise<Array<{ repo: string; key: string; createdBy: string; createdAt: string }>> {
  const rows = await db.all<SecretMetadataRow>(
    `SELECT secret_key, created_by, created_at
     FROM spindle_secrets
     WHERE repo_did = ?
     ORDER BY created_at ASC, secret_key ASC`,
    [repoDid],
  );
  return rows.map((row) => ({
    repo: repoDid,
    key: row.secret_key,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
  }));
}

export async function upsertSpindleSecretWithLimit(
  db: SqlDatabase,
  params: {
    repoDid: string;
    key: string;
    ciphertext: Uint8Array;
    iv: Uint8Array;
    createdBy: string;
    now?: number;
  },
): Promise<boolean> {
  const now = params.now ?? Date.now();
  const updated = await db.run(
    `UPDATE spindle_secrets
     SET ciphertext = ?, iv = ?, created_by = ?, created_at = ?
     WHERE repo_did = ? AND secret_key = ?`,
    [params.ciphertext, params.iv, params.createdBy, now, params.repoDid, params.key],
  );
  if (updated.changes > 0) {
    return true;
  }
  // Enforce the per-repo cap atomically in SQL so concurrent writes cannot exceed maxSecretsPerRepo
  const inserted = await db.run(
    `INSERT OR IGNORE INTO spindle_secrets (repo_did, secret_key, ciphertext, iv, created_by, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM spindle_secrets WHERE repo_did = ?) < ?`,
    [
      params.repoDid,
      params.key,
      params.ciphertext,
      params.iv,
      params.createdBy,
      now,
      params.repoDid,
      maxSecretsPerRepo,
    ],
  );
  return inserted.changes > 0;
}
