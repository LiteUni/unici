import {
  terminalBuildStatuses,
  toHydraNumericId,
  type Build,
  type BuildOutput,
  type BuildStatus,
  type TrustTier,
} from "@unici/shared";
import type { SqlDatabase, SqlStatement } from "../database.ts";
import { mapBuild, mapBuildOutput, type BuildOutputRow, type BuildRow } from "../mappers.ts";

export interface BuildPlanOutputInput {
  name: string;
  outPath: string;
  narHash?: string | null;
  narSize?: number | null;
}

export interface BuildPlanItemInput {
  attrPath: string;
  system: string;
  drvPath: string;
  nixName: string;
  isCached?: boolean;
  priority?: number;
  trustTier?: TrustTier;
  dependsOnDrvPaths?: string[];
  outputs: BuildPlanOutputInput[];
}

export interface OnBuildTerminalResult {
  unblockedBuildIds: string[];
  dependencyFailedBuildIds: string[];
}

const terminalStatusSet = new Set<BuildStatus>(terminalBuildStatuses);
const maxInClauseParams = 80;
const maxBatchStatements = 200;

function isBlockingFailureStatus(status: BuildStatus | undefined): boolean {
  return (
    status === "failed_build" ||
    status === "dependency_failed" ||
    status === "aborted_infra" ||
    status === "cancelled"
  );
}

interface GroupedBuildPlan {
  attrPath: string;
  system: string;
  drvPath: string;
  nixName: string;
  isCached: boolean;
  priority: number;
  trustTier: TrustTier;
  dependsOnDrvPaths: Set<string>;
  outputs: Map<string, BuildPlanOutputInput>;
}

export async function upsertBuildPlan(
  db: SqlDatabase,
  params: {
    evaluationId: string;
    projectId: string;
    jobsetId: string;
    trustTier: TrustTier;
    builds: readonly BuildPlanItemInput[];
  },
): Promise<Build[]> {
  const now = Date.now();
  const groupedByDrv = new Map<string, GroupedBuildPlan>();
  const keyToDrv = new Map<string, string>();

  // Group multi-output derivations sharing either drvPath or (system, attrPath) into one Build row
  for (const item of params.builds) {
    const attrKey = `${item.system}\0${item.attrPath}`;
    const canonicalDrv = groupedByDrv.has(item.drvPath)
      ? item.drvPath
      : (keyToDrv.get(attrKey) ?? item.drvPath);
    let group = groupedByDrv.get(canonicalDrv);
    if (!group) {
      group = {
        attrPath: item.attrPath,
        system: item.system,
        drvPath: canonicalDrv,
        nixName: item.nixName,
        isCached: item.isCached ?? false,
        priority: item.priority ?? 100,
        trustTier: item.trustTier ?? params.trustTier,
        dependsOnDrvPaths: new Set<string>(),
        outputs: new Map<string, BuildPlanOutputInput>(),
      };
      groupedByDrv.set(canonicalDrv, group);
      keyToDrv.set(attrKey, canonicalDrv);
    } else {
      group.isCached = group.isCached && (item.isCached ?? false);
      group.priority = Math.min(group.priority, item.priority ?? 100);
    }
    for (const dep of item.dependsOnDrvPaths ?? []) {
      if (dep !== group.drvPath) {
        group.dependsOnDrvPaths.add(dep);
      }
    }
    for (const output of item.outputs) {
      group.outputs.set(output.name, output);
    }
  }

  const existingRows = await db.all<BuildRow>("SELECT * FROM builds WHERE evaluation_id = ?", [
    params.evaluationId,
  ]);
  const existingByDrv = new Map<string, BuildRow>(existingRows.map((row) => [row.drv_path, row]));

  const statusByDrv = new Map<string, BuildStatus>();
  for (const row of existingRows) {
    statusByDrv.set(row.drv_path, row.status);
  }
  for (const group of groupedByDrv.values()) {
    if (group.isCached) {
      statusByDrv.set(group.drvPath, "cached");
    }
  }

  let pendingBatch: SqlStatement[] = [];
  for (const group of groupedByDrv.values()) {
    const existing = existingByDrv.get(group.drvPath);
    const deps = [...group.dependsOnDrvPaths];
    const hasUnfinishedDep = deps.some((dep) => {
      if (!groupedByDrv.has(dep) && !existingByDrv.has(dep)) {
        return false;
      }
      const depStatus = statusByDrv.get(dep);
      return depStatus !== "cached" && depStatus !== "succeeded";
    });
    const hasFailedDep = deps.some((dep) => isBlockingFailureStatus(statusByDrv.get(dep)));

    let status: BuildStatus;
    if (existing && existing.status !== "blocked" && existing.status !== "queued") {
      status = existing.status;
    } else if (group.isCached) {
      status = "cached";
    } else if (hasFailedDep) {
      status = "dependency_failed";
    } else if (hasUnfinishedDep) {
      status = "blocked";
    } else {
      status = "queued";
    }
    statusByDrv.set(group.drvPath, status);

    const buildId = existing?.id ?? crypto.randomUUID();
    const finishedAt =
      status === "cached" || status === "dependency_failed" ? (existing?.finished_at ?? now) : null;
    const groupStatements: SqlStatement[] = [
      {
        sql: `INSERT INTO builds (
          id, evaluation_id, project_id, jobset_id, attr_path, system, drv_path, nix_name,
          hydra_id, status, trust_tier, priority, is_cached, depends_on_drv_paths, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(evaluation_id, drv_path) DO UPDATE SET
          attr_path = excluded.attr_path,
          system = excluded.system,
          nix_name = excluded.nix_name,
          hydra_id = COALESCE(builds.hydra_id, excluded.hydra_id),
          status = CASE WHEN builds.status IN ('blocked', 'queued') THEN excluded.status ELSE builds.status END,
          priority = excluded.priority,
          is_cached = excluded.is_cached,
          depends_on_drv_paths = excluded.depends_on_drv_paths,
          updated_at = excluded.updated_at,
          finished_at = COALESCE(builds.finished_at, excluded.finished_at)`,
        params: [
          buildId,
          params.evaluationId,
          params.projectId,
          params.jobsetId,
          group.attrPath,
          group.system,
          group.drvPath,
          group.nixName,
          toHydraNumericId(buildId),
          status,
          group.trustTier,
          group.priority,
          group.isCached ? 1 : 0,
          JSON.stringify(deps),
          now,
          now,
          finishedAt,
        ],
      },
    ];

    for (const output of group.outputs.values()) {
      groupStatements.push({
        // Resolve builds.id in SQL so concurrent expansions hitting ON CONFLICT keep the persisted FK target
        sql: `INSERT INTO build_outputs (id, build_id, name, out_path, nar_hash, nar_size)
          SELECT ?, b.id, ?, ?, ?, ?
          FROM builds b
          WHERE b.evaluation_id = ? AND b.drv_path = ?
          ON CONFLICT(build_id, name) DO UPDATE SET
            out_path = excluded.out_path,
            nar_hash = COALESCE(excluded.nar_hash, build_outputs.nar_hash),
            nar_size = COALESCE(excluded.nar_size, build_outputs.nar_size)`,
        params: [
          crypto.randomUUID(),
          output.name,
          output.outPath,
          output.narHash ?? null,
          output.narSize ?? null,
          params.evaluationId,
          group.drvPath,
        ],
      });
    }

    if (
      pendingBatch.length > 0 &&
      pendingBatch.length + groupStatements.length > maxBatchStatements
    ) {
      await db.batch(pendingBatch);
      pendingBatch = [];
    }
    pendingBatch.push(...groupStatements);
  }

  if (pendingBatch.length > 0) {
    await db.batch(pendingBatch);
  }
  return listBuildsForEvaluation(db, params.evaluationId);
}

async function attachBuildOutputs(db: SqlDatabase, rows: BuildRow[]): Promise<Build[]> {
  if (rows.length === 0) {
    return [];
  }
  const outputsByBuild = new Map<string, BuildOutput[]>();
  for (let offset = 0; offset < rows.length; offset += maxInClauseParams) {
    const batch = rows.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const outputRows = await db.all<BuildOutputRow>(
      `SELECT * FROM build_outputs WHERE build_id IN (${placeholders}) ORDER BY name ASC`,
      batch.map((row) => row.id),
    );
    for (const outputRow of outputRows) {
      const existing = outputsByBuild.get(outputRow.build_id) ?? [];
      existing.push(mapBuildOutput(outputRow));
      outputsByBuild.set(outputRow.build_id, existing);
    }
  }
  return rows.map((row) => mapBuild(row, outputsByBuild.get(row.id) ?? []));
}

export async function listBuildsForEvaluationSummary(
  db: SqlDatabase,
  evaluationId: string,
): Promise<Build[]> {
  const rows = await db.all<BuildRow>(
    "SELECT * FROM builds WHERE evaluation_id = ? ORDER BY attr_path ASC, system ASC",
    [evaluationId],
  );
  return rows.map((row) => mapBuild(row, []));
}

export async function listBuildsForEvaluation(
  db: SqlDatabase,
  evaluationId: string,
): Promise<Build[]> {
  const rows = await db.all<BuildRow>(
    "SELECT * FROM builds WHERE evaluation_id = ? ORDER BY attr_path ASC, system ASC",
    [evaluationId],
  );
  return attachBuildOutputs(db, rows);
}

export async function getBuildById(db: SqlDatabase, buildId: string): Promise<Build | null> {
  const row = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [buildId]);
  if (!row) {
    return null;
  }
  const [build] = await attachBuildOutputs(db, [row]);
  return build ?? null;
}

export async function onBuildTerminal(
  db: SqlDatabase,
  params: {
    buildId: string;
    status: BuildStatus;
    finishedAt?: number;
  },
): Promise<OnBuildTerminalResult> {
  if (!terminalStatusSet.has(params.status)) {
    throw new Error(`Expected terminal build status, received: ${params.status}`);
  }
  const now = params.finishedAt ?? Date.now();
  const target = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [params.buildId]);
  if (!target) {
    throw new Error(`Build not found: ${params.buildId}`);
  }

  const updateTarget = await db.run(
    `UPDATE builds
     SET status = ?, updated_at = ?, finished_at = ?
     WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
    [params.status, now, now, params.buildId],
  );
  // Reconcile dependents even when target was already terminal so a failed propagation batch retries cleanly
  const effectiveTargetStatus = updateTarget.changes === 1 ? params.status : target.status;
  if (!terminalStatusSet.has(effectiveTargetStatus)) {
    return { unblockedBuildIds: [], dependencyFailedBuildIds: [] };
  }

  const evalBuilds = await db.all<BuildRow>("SELECT * FROM builds WHERE evaluation_id = ?", [
    target.evaluation_id,
  ]);
  const statusByDrv = new Map<string, BuildStatus>();
  for (const row of evalBuilds) {
    statusByDrv.set(row.drv_path, row.id === params.buildId ? effectiveTargetStatus : row.status);
  }

  const pendingTransitions: Array<{ id: string; kind: "queued" | "dependency_failed" }> = [];
  const statements: SqlStatement[] = [];
  const dependentsByDrv = new Map<string, BuildRow[]>();
  const unsatisfiedCountById = new Map<string, number>();
  const failedCountById = new Map<string, number>();
  const queue: BuildRow[] = [];
  const queuedIds = new Set<string>();

  // Parse dependency JSON once and propagate via BFS so worst-case chains stay O(V + E)
  for (const row of evalBuilds) {
    const currentStatus = statusByDrv.get(row.drv_path);
    if (currentStatus !== "blocked" && currentStatus !== "queued") {
      continue;
    }
    const deps = [...new Set(JSON.parse(row.depends_on_drv_paths) as string[])];
    if (deps.length === 0) {
      continue;
    }
    let unsatisfiedCount = 0;
    let failedCount = 0;
    for (const dep of deps) {
      const depStatus = statusByDrv.get(dep);
      if (isBlockingFailureStatus(depStatus)) {
        failedCount += 1;
      }
      if (depStatus !== undefined && depStatus !== "succeeded" && depStatus !== "cached") {
        unsatisfiedCount += 1;
      }
      const dependents = dependentsByDrv.get(dep) ?? [];
      dependents.push(row);
      dependentsByDrv.set(dep, dependents);
    }
    unsatisfiedCountById.set(row.id, unsatisfiedCount);
    failedCountById.set(row.id, failedCount);
    if (failedCount > 0 || (currentStatus === "blocked" && unsatisfiedCount === 0)) {
      queue.push(row);
      queuedIds.add(row.id);
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const row = queue[head]!;
    queuedIds.delete(row.id);
    const currentStatus = statusByDrv.get(row.drv_path);
    if (currentStatus !== "blocked" && currentStatus !== "queued") {
      continue;
    }
    const failedCount = failedCountById.get(row.id) ?? 0;
    if (failedCount > 0) {
      statusByDrv.set(row.drv_path, "dependency_failed");
      pendingTransitions.push({ id: row.id, kind: "dependency_failed" });
      statements.push({
        sql: "UPDATE builds SET status = 'dependency_failed', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('blocked', 'queued')",
        params: [now, now, row.id],
      });
      for (const dependent of dependentsByDrv.get(row.drv_path) ?? []) {
        const depStatus = statusByDrv.get(dependent.drv_path);
        if (depStatus !== "blocked" && depStatus !== "queued") {
          continue;
        }
        failedCountById.set(dependent.id, (failedCountById.get(dependent.id) ?? 0) + 1);
        if (!queuedIds.has(dependent.id)) {
          queue.push(dependent);
          queuedIds.add(dependent.id);
        }
      }
      continue;
    }
    if (currentStatus === "blocked" && (unsatisfiedCountById.get(row.id) ?? 0) === 0) {
      statusByDrv.set(row.drv_path, "queued");
      pendingTransitions.push({ id: row.id, kind: "queued" });
      statements.push({
        sql: "UPDATE builds SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'blocked'",
        params: [now, row.id],
      });
    }
  }

  const unblockedBuildIds: string[] = [];
  const dependencyFailedBuildIds: string[] = [];
  for (let offset = 0; offset < statements.length; offset += maxBatchStatements) {
    const batch = statements.slice(offset, offset + maxBatchStatements);
    const results = await db.batch(batch);
    for (let i = 0; i < batch.length; i += 1) {
      if ((results[i]?.changes ?? 0) === 1) {
        const transition = pendingTransitions[offset + i]!;
        if (transition.kind === "queued") {
          unblockedBuildIds.push(transition.id);
        } else {
          dependencyFailedBuildIds.push(transition.id);
        }
      }
    }
  }
  return { unblockedBuildIds, dependencyFailedBuildIds };
}

export async function releaseFailedBuildClaim(
  db: SqlDatabase,
  buildId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const result = await db.run(
    `UPDATE builds
     SET status = 'queued', current_attempt_id = NULL, updated_at = ?
     WHERE id = ?
       AND status = 'running'
       AND NOT EXISTS (
         SELECT 1 FROM attempts a
         WHERE a.build_id = builds.id AND a.status IN ('dispatched', 'running')
       )`,
    [nowMs, buildId],
  );
  return result.changes === 1;
}
