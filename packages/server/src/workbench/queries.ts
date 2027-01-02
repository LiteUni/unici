import {
  decodeUtf8,
  terminalBuildStatuses,
  type Attempt,
  type Build,
  type BuildStatus,
  type EvaluationStatus,
  type ForgeKind,
  type ResourceLedgerEntry,
  type UiCacheStatus,
  type UiEscalatedJob,
  type UiEvalBuildCounts,
  type UiEvaluationDiff,
  type UiEvaluationSummary,
  type UiJobsetSummary,
  type UiLogChunk,
  type UiPipelineItem,
  type UiProviderCooldown,
  type UiProviderStatus,
  type UiWorkflowGroup,
} from "@unici/shared";
import type { LoadedConfig } from "../config/config.ts";
import type { SqlDatabase, SqlParam } from "../db/database.ts";
import {
  mapAttempt,
  mapEvaluation,
  mapProviderCooldown,
  mapResourceLedger,
  type AttemptRow,
  type LogChunkRecord,
  type ProviderCooldownRow,
  type ResourceLedgerRow,
} from "../db/mappers.ts";
import { listJobsetsForProject } from "../db/repository.ts";
import type { EvalDiffResult } from "../facades/hydra/diff.ts";
import {
  addBuildStatusCount,
  emptyEvalBuildCounts,
  encodeEvalCursor,
  evaluationSummaryColumns,
  loadBuildCountsByEvalIds,
  loadJobsetCountsForProject,
  maxInClauseParams,
  type EvalCursor,
  type EvaluationJoinedRow,
} from "../facades/hydra/queries/index.ts";
import {
  assignWorkflowsAndSteps,
  spindleCollapsedBuildThreshold,
} from "../facades/spindle/mapping.ts";

const terminalBuildStatusSet = new Set<BuildStatus>(terminalBuildStatuses);

const defaultProviderOriginByKind: Record<"circleci" | "codemagic" | "cnb", string> = {
  circleci: "https://circleci.com",
  codemagic: "https://codemagic.io",
  cnb: "https://api.cnb.cool",
};

export function isTerminalBuildStatus(status: BuildStatus): boolean {
  return terminalBuildStatusSet.has(status);
}

export function shellQuoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildReproCommand(params: {
  flakeRef: string | null;
  attrPath: string;
  drvPath: string | null;
}): string | null {
  if (params.flakeRef) {
    return `nix build ${shellQuoteSingle(`${params.flakeRef}#${params.attrPath}`)}`;
  }
  if (params.drvPath) {
    return `nix build ${shellQuoteSingle(`${params.drvPath}^*`)}`;
  }
  return null;
}

export function buildShieldUrl(params: {
  projectSlug: string;
  jobsetName: string;
  attrPath: string;
  system?: string | null;
}): string {
  const base = `/job/${encodeURIComponent(params.projectSlug)}/${encodeURIComponent(params.jobsetName)}/${encodeURIComponent(params.attrPath)}/shield`;
  return params.system ? `${base}?system=${encodeURIComponent(params.system)}` : base;
}

export function decodeUiLogChunk(chunk: LogChunkRecord): UiLogChunk {
  return {
    id: chunk.id,
    attemptId: chunk.attemptId,
    stream: chunk.stream,
    text: decodeUtf8(chunk.payload),
    byteLength: chunk.byteLength,
    createdAt: chunk.createdAt,
  };
}

export function computeBuildCounts(builds: readonly Build[]): UiEvalBuildCounts {
  const counts = emptyEvalBuildCounts();
  for (const build of builds) {
    addBuildStatusCount(counts, build.status, 1);
  }
  return counts;
}

export function mapEvaluationDiff(diff: EvalDiffResult): UiEvaluationDiff {
  return {
    newlyFailing: diff.newlyFailing.map((entry) => ({
      build: entry.build,
      previousStatus: entry.previousStatus,
    })),
    newlySucceeding: diff.newlySucceeding.map((entry) => ({
      build: entry.build,
      previousStatus: entry.previousStatus,
    })),
    stillFailing: diff.stillFailing.map((entry) => ({
      build: entry.build,
      previousStatus: entry.previousStatus,
    })),
    cached: diff.cached,
    succeeded: diff.succeeded,
    running: diff.running,
    queued: diff.queued,
    blocked: diff.blocked,
    added: diff.added,
    removed: diff.removed,
  };
}

export async function loadAttemptsByBuildIds(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, Attempt[]>> {
  const attemptsByBuild = new Map<string, Attempt[]>();
  if (buildIds.length === 0) {
    return attemptsByBuild;
  }
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batch = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<AttemptRow>(
      `SELECT * FROM attempts WHERE build_id IN (${placeholders}) ORDER BY attempt_no ASC`,
      [...batch],
    );
    for (const row of rows) {
      let list = attemptsByBuild.get(row.build_id);
      if (!list) {
        list = [];
        attemptsByBuild.set(row.build_id, list);
      }
      list.push(mapAttempt(row));
    }
  }
  return attemptsByBuild;
}

export function buildWorkflowGroups(
  builds: readonly Build[],
  attemptsByBuild: ReadonlyMap<string, readonly Attempt[]>,
  evalError: string | null,
): UiWorkflowGroup[] {
  const workflowItems = builds.map((build) => {
    const attempts = attemptsByBuild.get(build.id) ?? [];
    const latestAttempt = attempts[attempts.length - 1];
    const error =
      latestAttempt?.failureMessage?.trim() || latestAttempt?.failureKind?.trim() || null;
    return {
      id: build.id,
      attrPath: build.attrPath,
      system: build.system,
      status: build.status,
      createdAt: build.createdAt,
      finishedAt: build.finishedAt,
      drvPath: build.drvPath,
      nixName: build.nixName,
      isCached: build.isCached,
      error,
      outputs: build.outputs.map((output) => ({ name: output.name, outPath: output.outPath })),
      attempts: attempts.map((attempt) => ({
        id: attempt.id,
        attemptNo: attempt.attemptNo,
        providerId: attempt.providerId,
        runnerName: attempt.runnerName,
        status: attempt.status,
        failureKind: attempt.failureKind,
        failureMessage: attempt.failureMessage,
        exitCode: attempt.exitCode,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
      })),
    };
  });

  const plan = assignWorkflowsAndSteps(workflowItems);
  return plan.workflows.map((workflow) => {
    const assignments = plan.buildsByWorkflowId.get(workflow.id) ?? [];
    const error = workflow.error ?? (workflow.status === "failed" ? evalError : null);
    return {
      id: workflow.id,
      status: workflow.status,
      collapsed: plan.collapsed,
      startedAt: workflow.startedAt ?? null,
      finishedAt: workflow.finishedAt ?? null,
      error: error ?? null,
      steps: assignments.map((assignment) => ({
        step: assignment.step,
        buildId: assignment.build.id,
        attrPath: assignment.build.attrPath,
        system: assignment.build.system,
        status: assignment.build.status,
        isCached: assignment.build.isCached === true,
        createdAt: assignment.build.createdAt,
        finishedAt: assignment.build.finishedAt,
        error: assignment.build.error ?? null,
        outputs: [...(assignment.build.outputs ?? [])],
        attempts: [...(assignment.build.attempts ?? [])],
      })),
    };
  });
}

export async function loadActiveAttemptCount(db: SqlDatabase): Promise<number> {
  const row = await db.first<{ count: number }>(
    `SELECT COUNT(*) AS count
     FROM attempts a
     JOIN builds b ON b.id = a.build_id
     JOIN projects p ON p.id = b.project_id
     WHERE a.status IN ('dispatched', 'running') AND p.visibility = 'public'`,
  );
  return Number(row?.count ?? 0);
}

export async function loadRunningEvaluationCount(db: SqlDatabase): Promise<number> {
  const row = await db.first<{ count: number }>(
    `SELECT COUNT(*) AS count
     FROM evaluations e
     JOIN projects p ON p.id = e.project_id
     WHERE p.visibility = 'public' AND e.status IN ('pending', 'running')`,
  );
  return Number(row?.count ?? 0);
}

export async function loadJobsetSummariesForProject(
  db: SqlDatabase,
  projectId: string,
): Promise<UiJobsetSummary[]> {
  const [jobsets, countsByJobset, latestEvalRows] = await Promise.all([
    listJobsetsForProject(db, projectId),
    loadJobsetCountsForProject(db, projectId),
    db.all<EvaluationJoinedRow>(
      `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, j.name AS jobset_name
       FROM jobsets j
       JOIN projects p ON p.id = j.project_id
       JOIN evaluations e ON e.id = (
         SELECT e2.id
         FROM evaluations e2
         WHERE e2.jobset_id = j.id
         ORDER BY e2.created_at DESC, e2.run_seq DESC, e2.id DESC
         LIMIT 1
       )
       WHERE j.project_id = ?`,
      [projectId],
    ),
  ]);
  const countsByEval = await loadBuildCountsByEvalIds(
    db,
    latestEvalRows.map((row) => row.id),
  );
  const latestByJobset = new Map<string, UiEvaluationSummary>();
  for (const row of latestEvalRows) {
    latestByJobset.set(row.jobset_id, {
      evaluation: mapEvaluation(row),
      projectSlug: row.project_slug,
      jobsetName: row.jobset_name,
      buildCounts: countsByEval.get(row.id) ?? emptyEvalBuildCounts(),
    });
  }
  return jobsets.map((jobset) => ({
    jobset,
    counts: countsByJobset.get(jobset.id) ?? {
      evalCount: 0,
      scheduledCount: 0,
      succeededCount: 0,
      failedCount: 0,
      lastCheckedAtMs: null,
    },
    latestEvaluation: latestByJobset.get(jobset.id) ?? null,
  }));
}

export async function loadProjectResourceLedger(
  db: SqlDatabase,
  projectId: string,
  limit = 100,
): Promise<ResourceLedgerEntry[]> {
  const rows = await db.all<ResourceLedgerRow>(
    `SELECT * FROM resource_ledger
     WHERE project_id = ?
     ORDER BY escalation_count DESC, updated_at DESC
     LIMIT ?`,
    [projectId, limit],
  );
  return rows.map(mapResourceLedger);
}

export async function loadPublicResourceLedger(
  db: SqlDatabase,
  limit = 100,
): Promise<UiEscalatedJob[]> {
  const rows = await db.all<ResourceLedgerRow & { project_slug: string }>(
    `SELECT r.*, p.slug AS project_slug
     FROM resource_ledger r
     JOIN projects p ON p.id = r.project_id
     WHERE p.visibility = 'public'
     ORDER BY r.escalation_count DESC, r.updated_at DESC
     LIMIT ?`,
    [limit],
  );
  return rows.map((row) => {
    const entry = mapResourceLedger(row);
    return {
      projectId: entry.projectId,
      projectSlug: row.project_slug,
      attrPath: entry.attrPath,
      system: entry.system,
      minMemoryMb: entry.minMemoryMb,
      minDiskGb: entry.minDiskGb,
      minTimeoutSec: entry.minTimeoutSec,
      lastFailureKind: entry.lastFailureKind,
      escalationCount: entry.escalationCount,
      updatedAt: entry.updatedAt,
    };
  });
}

export async function listPublicPipelines(
  db: SqlDatabase,
  params: {
    q: string;
    status: EvaluationStatus | null;
    limit: number;
    cursor: EvalCursor | null;
  },
): Promise<{ pipelines: UiPipelineItem[]; nextCursor: string | null }> {
  const clauses = ["p.visibility = 'public'"];
  const sqlParams: SqlParam[] = [];
  if (params.status !== null) {
    clauses.push("e.status = ?");
    sqlParams.push(params.status);
  }
  if (params.q.length > 0) {
    // Use instr() instead of LIKE so long filters never hit D1's 50-byte LIKE pattern limit
    const needle = params.q.toLowerCase();
    clauses.push(
      "(instr(LOWER(p.slug), ?) > 0 OR instr(LOWER(j.name), ?) > 0 OR instr(LOWER(e.commit_sha), ?) > 0 OR instr(LOWER(COALESCE(e.git_ref, '')), ?) > 0)",
    );
    sqlParams.push(needle, needle, needle, needle);
  }
  if (params.cursor !== null) {
    clauses.push("(e.created_at < ? OR (e.created_at = ? AND e.id < ?))");
    sqlParams.push(params.cursor.createdAt, params.cursor.createdAt, params.cursor.id);
  }
  sqlParams.push(params.limit + 1);

  type PipelineJoinedRow = EvaluationJoinedRow & { forge: ForgeKind };
  const rows = await db.all<PipelineJoinedRow>(
    `SELECT ${evaluationSummaryColumns}, p.slug AS project_slug, p.forge AS forge, j.name AS jobset_name
     FROM evaluations e
     JOIN projects p ON p.id = e.project_id
     JOIN jobsets j ON j.id = e.jobset_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT ?`,
    sqlParams,
  );
  const hasMore = rows.length > params.limit;
  const pageRows = hasMore ? rows.slice(0, params.limit) : rows;
  const evalIds = pageRows.map((row) => row.id);
  const [countsByEval, workflowCountByEval] = await Promise.all([
    loadBuildCountsByEvalIds(db, evalIds),
    loadWorkflowCountsByEvalIds(db, evalIds),
  ]);

  const pipelines: UiPipelineItem[] = pageRows.map((row) => ({
    evaluation: mapEvaluation(row),
    projectSlug: row.project_slug,
    jobsetName: row.jobset_name,
    forge: row.forge,
    buildCounts: countsByEval.get(row.id) ?? emptyEvalBuildCounts(),
    workflowCount: workflowCountByEval.get(row.id) ?? 1,
    wsPath: `/xrpc/org.tangled.ci.subscribePipelineLogs?repo=${encodeURIComponent(row.project_slug)}&pipeline=${encodeURIComponent(row.id)}`,
  }));
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow !== undefined
      ? encodeEvalCursor({ createdAt: lastRow.created_at, id: lastRow.id })
      : null;
  return { pipelines, nextCursor };
}

async function loadWorkflowCountsByEvalIds(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (evaluationIds.length === 0) {
    return result;
  }
  // Halve batch size because the IN list appears twice in the CTE query
  const evalBatchSize = Math.floor(maxInClauseParams / 2);
  for (let offset = 0; offset < evaluationIds.length; offset += evalBatchSize) {
    const batch = evaluationIds.slice(offset, offset + evalBatchSize);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<{ evaluation_id: string; workflow_count: number }>(
      `WITH attr_systems AS (
         SELECT evaluation_id, attr_path, COUNT(DISTINCT system) AS sys_cnt, COUNT(*) AS row_cnt
         FROM builds
         WHERE evaluation_id IN (${placeholders})
         GROUP BY evaluation_id, attr_path
       ),
       eval_totals AS (
         SELECT evaluation_id, SUM(row_cnt) AS total_builds
         FROM attr_systems
         GROUP BY evaluation_id
       )
       SELECT b.evaluation_id,
              CASE
                WHEN et.total_builds > ? THEN COUNT(DISTINCT REPLACE(b.system, '/', ':'))
                ELSE COUNT(DISTINCT REPLACE(
                  CASE WHEN a.sys_cnt > 1 THEN b.system || ':' || b.attr_path ELSE b.attr_path END,
                  '/', ':'
                ))
              END AS workflow_count
       FROM builds b
       JOIN attr_systems a ON a.evaluation_id = b.evaluation_id AND a.attr_path = b.attr_path
       JOIN eval_totals et ON et.evaluation_id = b.evaluation_id
       WHERE b.evaluation_id IN (${placeholders})
       GROUP BY b.evaluation_id, et.total_builds`,
      [...batch, spindleCollapsedBuildThreshold, ...batch],
    );
    for (const row of rows) {
      result.set(row.evaluation_id, Number(row.workflow_count));
    }
  }
  for (const evalId of evaluationIds) {
    if (!result.has(evalId)) {
      result.set(evalId, 1);
    }
  }
  return result;
}

export function sanitizeHttpOrigin(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  return parsed.origin;
}

function parseOptionalPositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function parseAllowedProjects(projects: readonly string[], metadataProjects?: string): string[] {
  const raw =
    projects.length > 0
      ? projects
      : (metadataProjects ?? "")
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
  const normalized = [...new Set(raw.map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
  return normalized.includes("*") ? [] : normalized;
}

export async function loadActiveProviderCooldowns(
  db: SqlDatabase,
  providerIds: readonly string[],
  nowMs = Date.now(),
): Promise<Map<string, UiProviderCooldown>> {
  const cooldowns = new Map<string, UiProviderCooldown>();
  if (providerIds.length === 0) {
    return cooldowns;
  }
  for (let offset = 0; offset < providerIds.length; offset += maxInClauseParams) {
    const batch = providerIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<ProviderCooldownRow>(
      `SELECT * FROM provider_cooldowns
       WHERE provider_id IN (${placeholders}) AND cooldown_until > ?`,
      [...batch, nowMs],
    );
    for (const row of rows) {
      const record = mapProviderCooldown(row);
      cooldowns.set(record.providerId, {
        reason: record.reason,
        cooldownUntil: record.cooldownUntil,
        updatedAt: record.updatedAt,
      });
    }
  }
  return cooldowns;
}

export function buildSanitizedProviders(
  config: LoadedConfig,
  envLookup: (name: string) => string | undefined,
  cooldownsById: ReadonlyMap<string, UiProviderCooldown>,
): UiProviderStatus[] {
  return config.providers.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    enabled: entry.enabled,
    configured: entry.tokenEnv ? Boolean(envLookup(entry.tokenEnv)?.trim()) : false,
    trustTiers: [...entry.trustTiers],
    systems: [...entry.systems],
    allowedProjects: parseAllowedProjects(entry.projects, entry.metadata.projects),
    maxMemoryMb: parseOptionalPositiveNumber(entry.metadata.maxMemoryMb, 16_384),
    maxDiskGb: parseOptionalPositiveNumber(entry.metadata.maxDiskGb, 80),
    maxTimeoutSec: parseOptionalPositiveNumber(entry.metadata.maxTimeoutSec, 3600),
    priority: parseOptionalPositiveNumber(entry.metadata.priority, 100),
    endpointOrigin: entry.endpoint
      ? sanitizeHttpOrigin(entry.endpoint)
      : defaultProviderOriginByKind[entry.kind],
    cooldown: cooldownsById.get(entry.id) ?? null,
  }));
}

export function buildSanitizedCaches(
  config: LoadedConfig,
  envLookup: (name: string) => string | undefined,
): UiCacheStatus[] {
  return config.caches.map((entry) => {
    const writeConfigured =
      entry.kind === "firn"
        ? Boolean(entry.manualPushTokenEnv && envLookup(entry.manualPushTokenEnv)?.trim())
        : entry.kind === "attic"
          ? Boolean(entry.tokenSecretEnv && envLookup(entry.tokenSecretEnv)?.trim())
          : false;
    return {
      id: entry.id,
      kind: entry.kind,
      priority: entry.priority,
      origin: sanitizeHttpOrigin(entry.url) ?? "",
      hasPublicKey: Boolean(entry.publicKey && entry.publicKey.trim().length > 0),
      mainCache: entry.mainCache ?? null,
      prStagingCache: entry.prStagingCache ?? null,
      allowPrStagingWrite: Boolean(entry.allowPrStagingWrite),
      writeConfigured,
    };
  });
}
