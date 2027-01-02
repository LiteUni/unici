import {
  terminalBuildStatuses,
  type Attempt,
  type Build,
  type BuildStatus,
  type Evaluation,
  type EvaluationStatus,
  type ForgeKind,
  type Jobset,
  type Project,
  type ResourceLedgerEntry,
  type TrustTier,
  type Visibility,
} from "@unici/shared";
import type { SqlDatabase, SqlParam } from "../../../db/database.ts";
import {
  mapBuild,
  mapBuildOutput,
  mapEvaluation,
  mapJobset,
  mapProject,
  type BuildOutputRow,
  type BuildRow,
  type EvaluationRow,
  type JobsetRow,
  type LogChunkRecord,
  type ProjectRow,
} from "../../../db/mappers.ts";
import { getResourceLedgerEntry, listAttemptsForBuild } from "../../../db/repository.ts";
import { mapLogChunk, type LogChunkRow } from "../../../db/mappers.ts";
import { isFailingBuildStatus, isPassingBuildStatus } from "../diff.ts";
import {
  attachOutputsAndAttempts,
  defaultJobHistoryLimit,
  evaluationSummaryColumns,
  loadBuildCountsByEvalIds,
  logBatchSize,
  maxAllLogBytes,
  maxAllLogChunks,
  type ShieldStatus,
} from "./shared.ts";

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

async function selectLogChunkWindow(
  db: SqlDatabase,
  params: {
    buildId: string;
    afterId: number;
    maxChunks: number;
    maxBytes: number;
  },
): Promise<{
  endId: number | null;
  selectedCount: number;
  selectedBytes: number;
  hasMore: boolean;
  hitByteCap: boolean;
}> {
  if (params.maxChunks <= 0) {
    return {
      endId: null,
      selectedCount: 0,
      selectedBytes: 0,
      hasMore: false,
      hitByteCap: false,
    };
  }
  const probeLimit = Math.min(params.maxChunks + 1, 1000);
  const metaRows = await db.all<{ id: number; byte_length: number }>(
    `SELECT id, byte_length
     FROM log_chunks
     WHERE build_id = ? AND id > ?
     ORDER BY id ASC
     LIMIT ?`,
    [params.buildId, params.afterId, probeLimit],
  );
  const hasExtraRow = metaRows.length > params.maxChunks;
  const candidateRows = hasExtraRow ? metaRows.slice(0, params.maxChunks) : metaRows;
  let endId: number | null = null;
  let selectedCount = 0;
  let selectedBytes = 0;
  let hitByteCap = false;
  for (const row of candidateRows) {
    const byteLength = Number(row.byte_length);
    if (selectedCount > 0 && selectedBytes + byteLength > params.maxBytes) {
      hitByteCap = true;
      break;
    }
    endId = Number(row.id);
    selectedCount += 1;
    selectedBytes += byteLength;
  }
  return {
    endId,
    selectedCount,
    selectedBytes,
    hasMore: hasExtraRow || hitByteCap,
    hitByteCap,
  };
}

export async function readNextLogStreamBatch(
  db: SqlDatabase,
  params: {
    buildId: string;
    afterId: number;
    maxChunks?: number;
    maxBytes?: number;
  },
): Promise<{ logChunks: LogChunkRecord[]; hasMore: boolean }> {
  const window = await selectLogChunkWindow(db, {
    buildId: params.buildId,
    afterId: params.afterId,
    maxChunks: Math.min(Math.max(params.maxChunks ?? 200, 1), 500),
    maxBytes: params.maxBytes ?? 1024 * 1024,
  });
  if (window.endId === null || window.selectedCount === 0) {
    return { logChunks: [], hasMore: false };
  }
  const rows = await db.all<LogChunkRow>(
    `SELECT * FROM log_chunks
     WHERE build_id = ? AND id > ? AND id <= ?
     ORDER BY id ASC`,
    [params.buildId, params.afterId, window.endId],
  );
  return { logChunks: rows.map(mapLogChunk), hasMore: window.hasMore };
}

export async function readBoundedLogChunks(
  db: SqlDatabase,
  params: {
    buildId: string;
    afterId?: number;
    maxChunks: number;
    maxBytes: number;
  },
): Promise<{ logChunks: LogChunkRecord[]; logsTruncated: boolean }> {
  const logChunks: LogChunkRecord[] = [];
  let logsTruncated = false;
  let afterId = params.afterId ?? 0;
  let totalBytes = 0;
  while (logChunks.length < params.maxChunks && totalBytes < params.maxBytes) {
    const remainingChunks = params.maxChunks - logChunks.length;
    const remainingBytes = params.maxBytes - totalBytes;
    const batchLimit = Math.min(logBatchSize, remainingChunks);
    const window = await selectLogChunkWindow(db, {
      buildId: params.buildId,
      afterId,
      maxChunks: batchLimit,
      maxBytes: remainingBytes,
    });
    if (window.endId === null || window.selectedCount === 0) {
      break;
    }
    const rows = await db.all<LogChunkRow>(
      `SELECT * FROM log_chunks
       WHERE build_id = ? AND id > ? AND id <= ?
       ORDER BY id ASC`,
      [params.buildId, afterId, window.endId],
    );
    for (const row of rows) {
      const chunk = mapLogChunk(row);
      logChunks.push(chunk);
      totalBytes += chunk.byteLength;
      afterId = chunk.id;
    }
    if (window.hitByteCap) {
      logsTruncated = true;
      break;
    }
    if (!window.hasMore) {
      break;
    }
    if (logChunks.length >= params.maxChunks || totalBytes >= params.maxBytes) {
      logsTruncated = true;
      break;
    }
  }
  return { logChunks, logsTruncated };
}

export async function hasJobBuild(
  db: SqlDatabase,
  params: {
    projectId: string;
    jobsetId: string;
    jobAttrPath: string;
  },
): Promise<boolean> {
  const row = await db.first<{ id: string }>(
    `SELECT id FROM builds
     WHERE project_id = ? AND jobset_id = ? AND attr_path = ?
     LIMIT 1`,
    [params.projectId, params.jobsetId, params.jobAttrPath],
  );
  return row !== null;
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
    evaluation: mapEvaluation({
      id: row.evaluation_id,
      project_id: row.project_id,
      jobset_id: row.jobset_id,
      commit_sha: row.eval_commit_sha,
      run_seq: row.eval_run_seq,
      git_ref: row.eval_git_ref,
      flake_ref: row.eval_flake_ref,
      hydra_id: row.eval_hydra_id,
      status: row.eval_status,
      trust_tier: row.eval_trust_tier,
      eval_error: row.eval_error,
      started_at: row.eval_started_at,
      finished_at: row.eval_finished_at,
      created_at: row.eval_created_at,
    }),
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
): Promise<{ id: string; status: BuildStatus } | null> {
  const row = await db.first<{ id: string; status: BuildStatus; visibility: Visibility }>(
    `SELECT b.id, b.status, p.visibility
     FROM builds b
     JOIN projects p ON p.id = b.project_id
     WHERE b.id = ?`,
    [buildId],
  );
  if (!row || row.visibility !== "public") {
    return null;
  }
  return { id: row.id, status: row.status };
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
    project: mapProject({
      id: row.project_id,
      slug: row.project_slug,
      display_name: row.project_display_name,
      description: row.project_description,
      forge: row.project_forge,
      repo_url: row.project_repo_url,
      default_branch: row.project_default_branch,
      visibility: row.project_visibility,
      enabled: row.project_enabled,
      created_at: row.project_created_at,
      updated_at: row.project_updated_at,
    }),
    jobset: mapJobset({
      id: row.jobset_id,
      project_id: row.project_id,
      name: row.jobset_name,
      description: row.jobset_description,
      branch: row.jobset_branch,
      flake_ref: row.jobset_flake_ref,
      enabled: row.jobset_enabled,
      hidden: row.jobset_hidden,
      check_interval_sec: row.jobset_check_interval_sec,
      scheduling_shares: row.jobset_scheduling_shares,
      keep_nr: row.jobset_keep_nr,
      created_at: row.jobset_created_at,
      updated_at: row.jobset_updated_at,
    }),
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
