import { Hono, type Context } from "hono";
import type {
  Build,
  Evaluation,
  EvaluationStatus,
  UiBuildDetailResponse,
  UiBuildLogsResponse,
  UiEvaluationDetailResponse,
  UiInfrastructureResponse,
  UiJobHistoryResponse,
  UiJobsetDetailResponse,
  UiJobsetEvalsResponse,
  UiJobsetMatrixCell,
  UiOverviewResponse,
  UiPipelinesResponse,
  UiProjectDetailResponse,
  UiProjectsResponse,
} from "@unici/shared";
import type { LoadedConfig } from "../config/config.ts";
import type { SqlDatabase } from "../db/database.ts";
import {
  getBuildLogBytes,
  getJobset,
  getProjectBySlug,
  resolveBuildId,
  resolveEvaluationId,
} from "../db/repository.ts";
import { diffEvaluations, isFailingBuildStatus, type FlakeLock } from "../facades/hydra/diff.ts";
import {
  decodeParam,
  parseNonNegativeInt,
  parseOptionalQuery,
  parsePositiveLimit,
  resolveEntityId,
} from "../facades/hydra/negotiation.ts";
import {
  listEvaluationsForJobsetPaginated,
  loadActiveAttempts,
  loadBuildDetail,
  loadDashboardData,
  loadEvaluationDetail,
  loadJobHistory,
  loadJobsetCounts,
  loadJobsetMatrix,
  loadProjectEvaluations,
  loadPublicBuildForLogs,
  logBatchSize,
  maxAllLogBytes,
  parseEvalCursor,
  readBoundedLogChunks,
  resolveEvaluationFlakeLocks,
  type BuildFilterStatus,
  type JobFilterParams,
} from "../facades/hydra/queries/index.ts";
import {
  buildReproCommand,
  buildSanitizedCaches,
  buildSanitizedProviders,
  buildShieldUrl,
  buildWorkflowGroups,
  computeBuildCounts,
  decodeUiLogChunk,
  isTerminalBuildStatus,
  listPublicPipelines,
  loadActiveAttemptCount,
  loadActiveProviderCooldowns,
  loadAttemptsByBuildIds,
  loadJobsetSummariesForProject,
  loadProjectResourceLedger,
  loadPublicResourceLedger,
  loadRunningEvaluationCount,
  mapEvaluationDiff,
} from "./queries.ts";

export interface WorkbenchRouteDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  envLookup?: (name: string) => string | undefined;
  instanceName?: string;
  logChunkLimit?: number;
  loadFlakeLock?: (evaluation: Evaluation) => Promise<FlakeLock | string | null>;
}

const defaultEvalLimit = 20;
const defaultLogChunkLimit = 200;
const defaultPipelinesLimit = 20;
const jobsApiPrefix = "/api/v1/ui/jobs/";
const validEvalStatuses = new Set<string>([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

function parseJobFilterParams(c: Context): JobFilterParams {
  const rawStatus = c.req.query("status");
  let status: BuildFilterStatus = "all";
  if (rawStatus === "failing" || rawStatus === "changed" || rawStatus === "uncached") {
    status = rawStatus;
  }
  return {
    q: (c.req.query("q") ?? "").trim(),
    system: (c.req.query("system") ?? "").trim(),
    status,
  };
}

function parseJobWildcardPath(requestUrl: string): {
  projectSlug: string;
  jobsetName: string;
  attrPath: string;
} | null {
  const { pathname } = new URL(requestUrl);
  if (!pathname.startsWith(jobsApiPrefix)) {
    return null;
  }
  const rest = pathname.slice(jobsApiPrefix.length);
  const firstSlash = rest.indexOf("/");
  if (firstSlash <= 0) {
    return null;
  }
  const secondSlash = rest.indexOf("/", firstSlash + 1);
  if (secondSlash <= firstSlash + 1) {
    return null;
  }
  const projectSlug = decodeParam(rest.slice(0, firstSlash));
  const jobsetName = decodeParam(rest.slice(firstSlash + 1, secondSlash));
  const attrPath = decodeParam(rest.slice(secondSlash + 1));
  if (!projectSlug || !jobsetName || !attrPath) {
    return null;
  }
  return { projectSlug, jobsetName, attrPath };
}

function filterEvaluationBuilds(
  builds: readonly Build[],
  previousBuilds: readonly Build[] | null,
  filter: JobFilterParams,
): Build[] {
  const needle = filter.q.toLowerCase();
  const previousByKey =
    filter.status === "changed" && previousBuilds
      ? new Map(previousBuilds.map((build) => [`${build.system}\0${build.attrPath}`, build]))
      : null;
  return builds.filter((build) => {
    if (needle.length > 0 && !build.attrPath.toLowerCase().includes(needle)) {
      return false;
    }
    if (filter.system.length > 0 && build.system !== filter.system) {
      return false;
    }
    if (filter.status === "failing") {
      return isFailingBuildStatus(build.status);
    }
    if (filter.status === "uncached") {
      return !build.isCached && build.status !== "cached";
    }
    if (filter.status === "changed" && previousByKey) {
      const previous = previousByKey.get(`${build.system}\0${build.attrPath}`);
      return !previous || previous.status !== build.status;
    }
    return true;
  });
}

export function createWorkbenchRoutes(deps: WorkbenchRouteDeps): Hono {
  const app = new Hono();
  const envLookup = deps.envLookup ?? (() => undefined);
  const instanceName = deps.instanceName ?? "unici";
  const logChunkLimit = deps.logChunkLimit ?? defaultLogChunkLimit;

  app.get("/api/v1/ui/overview", async (c) => {
    const [dashboard, runningEvaluations, activeAttemptsCount] = await Promise.all([
      loadDashboardData(deps.db),
      loadRunningEvaluationCount(deps.db),
      loadActiveAttemptCount(deps.db),
    ]);
    const payload: UiOverviewResponse = {
      instance: {
        name: instanceName,
        spindleEnabled: deps.config.spindle.enabled,
        spindleDid: deps.config.spindle.did,
        publicBaseUrl: deps.config.publicBaseUrl,
      },
      counts: {
        projects: dashboard.projects.length,
        jobsets: dashboard.totalJobsets,
        runningEvaluations,
        activeAttempts: activeAttemptsCount,
        providers: deps.config.providers.length,
        caches: deps.config.caches.length,
      },
      projects: dashboard.projects,
      recentEvaluations: dashboard.recentEvaluations,
      activeAttempts: dashboard.activeAttempts,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/projects", async (c) => {
    const dashboard = await loadDashboardData(deps.db);
    const payload: UiProjectsResponse = { projects: dashboard.projects };
    return c.json(payload);
  });

  app.get("/api/v1/ui/projects/:project", async (c) => {
    const slug = decodeParam(c.req.param("project"));
    const project = await getProjectBySlug(deps.db, slug);
    if (!project || project.visibility !== "public") {
      return c.json({ error: `Project "${slug}" was not found.` }, 404);
    }
    const [jobsets, recentEvaluations, resourceLedger] = await Promise.all([
      loadJobsetSummariesForProject(deps.db, project.id),
      loadProjectEvaluations(deps.db, project.id, 15),
      loadProjectResourceLedger(deps.db, project.id),
    ]);
    const payload: UiProjectDetailResponse = {
      project,
      jobsets,
      recentEvaluations,
      resourceLedger,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/jobsets/:project/:jobset", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return c.json({ error: `Project "${projectSlug}" was not found.` }, 404);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return c.json({ error: `Jobset "${projectSlug}/${jobsetName}" was not found.` }, 404);
    }
    const filter = parseJobFilterParams(c);
    const [counts, matrix, evalPage] = await Promise.all([
      loadJobsetCounts(deps.db, jobset.id),
      loadJobsetMatrix(deps.db, { jobsetId: jobset.id, filter }),
      listEvaluationsForJobsetPaginated(deps.db, { jobsetId: jobset.id, limit: 10, cursor: null }),
    ]);
    const payload: UiJobsetDetailResponse = {
      project,
      jobset,
      counts,
      matrix: {
        evaluations: matrix.evaluations,
        rows: matrix.rows.map((row) => {
          const cellsByEvalId: Record<string, UiJobsetMatrixCell> = {};
          for (const [evalId, cell] of row.cellsByEvalId) {
            cellsByEvalId[evalId] = cell;
          }
          return {
            attrPath: row.attrPath,
            system: row.system,
            cellsByEvalId,
          };
        }),
        availableSystems: matrix.availableSystems,
        totalMatchedRows: matrix.totalMatchedRows,
        totalUnfilteredRows: matrix.totalUnfilteredRows,
        truncated: matrix.truncated,
        evalLimit: matrix.evalLimit,
        rowLimit: matrix.rowLimit,
      },
      recentEvaluations: evalPage.items,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/jobsets/:project/:jobset/evals", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const limit = parsePositiveLimit(c.req.query("limit"), defaultEvalLimit);
    if (limit === null) {
      return c.json({ error: "Query parameter 'limit' must be a positive integer." }, 400);
    }
    const rawCursor = c.req.query("cursor");
    const cursor =
      rawCursor !== undefined && rawCursor.length > 0 ? parseEvalCursor(rawCursor) : null;
    if (rawCursor !== undefined && rawCursor.length > 0 && cursor === null) {
      return c.json({ error: "Query parameter 'cursor' is malformed." }, 400);
    }
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return c.json({ error: `Project "${projectSlug}" was not found.` }, 404);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return c.json({ error: `Jobset "${projectSlug}/${jobsetName}" was not found.` }, 404);
    }
    const page = await listEvaluationsForJobsetPaginated(deps.db, {
      jobsetId: jobset.id,
      limit,
      cursor,
    });
    const payload: UiJobsetEvalsResponse = {
      project,
      jobset,
      evaluations: page.items,
      nextCursor: page.nextCursor,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/evals/:id", async (c) => {
    const rawEvalId = decodeParam(c.req.param("id"));
    const resolved = await resolveEntityId(resolveEvaluationId, deps.db, rawEvalId, "Evaluation");
    if (!resolved.ok) {
      return c.json({ error: resolved.message }, resolved.status);
    }
    const detail = await loadEvaluationDetail(deps.db, resolved.id);
    if (!detail || detail.project.visibility !== "public") {
      return c.json({ error: `Evaluation "${rawEvalId}" was not found.` }, 404);
    }
    const [{ flakeLockDiff }, attemptsByBuild] = await Promise.all([
      resolveEvaluationFlakeLocks(detail.evaluation, detail.previousEvaluation, deps.loadFlakeLock),
      loadAttemptsByBuildIds(
        deps.db,
        detail.builds.map((build) => build.id),
      ),
    ]);
    const diff = diffEvaluations(detail.previousBuilds, detail.builds);
    const filter = parseJobFilterParams(c);
    const hasFilter = filter.q.length > 0 || filter.system.length > 0 || filter.status !== "all";
    const payload: UiEvaluationDetailResponse = {
      project: detail.project,
      jobset: detail.jobset,
      evaluation: detail.evaluation,
      previousEvaluationId: detail.previousEvaluation?.id ?? null,
      bindings: detail.bindings,
      buildCounts: computeBuildCounts(detail.builds),
      diff: mapEvaluationDiff(diff),
      flakeLockDiff,
      workflows: buildWorkflowGroups(detail.builds, attemptsByBuild, detail.evaluation.evalError),
      builds: hasFilter
        ? filterEvaluationBuilds(detail.builds, detail.previousBuilds, filter)
        : detail.builds,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/builds/:id/logs", async (c) => {
    const rawBuildId = decodeParam(c.req.param("id"));
    const afterId = parseNonNegativeInt(c.req.query("afterId"), 0);
    if (afterId === null) {
      return c.json({ error: "Query parameter 'afterId' must be a non-negative integer." }, 400);
    }
    const limit = parsePositiveLimit(c.req.query("limit"), logBatchSize, logBatchSize);
    if (limit === null) {
      return c.json({ error: "Query parameter 'limit' must be a positive integer." }, 400);
    }
    const resolved = await resolveEntityId(resolveBuildId, deps.db, rawBuildId, "Build");
    if (!resolved.ok) {
      return c.json({ error: resolved.message }, resolved.status);
    }
    const publicBuild = await loadPublicBuildForLogs(deps.db, resolved.id);
    if (!publicBuild) {
      return c.json({ error: `Build "${rawBuildId}" was not found.` }, 404);
    }
    const [{ logChunks }, totalBytes] = await Promise.all([
      readBoundedLogChunks(deps.db, {
        buildId: publicBuild.id,
        afterId,
        maxChunks: limit,
        maxBytes: maxAllLogBytes,
      }),
      getBuildLogBytes(deps.db, publicBuild.id),
    ]);
    const chunks = logChunks.map(decodeUiLogChunk);
    const nextChunkId = chunks.length > 0 ? chunks[chunks.length - 1]!.id : afterId;
    const payload: UiBuildLogsResponse = {
      buildId: publicBuild.id,
      status: publicBuild.status,
      isTerminal: isTerminalBuildStatus(publicBuild.status),
      totalBytes,
      nextChunkId,
      chunks,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/builds/:id", async (c) => {
    const rawBuildId = decodeParam(c.req.param("id"));
    const resolved = await resolveEntityId(resolveBuildId, deps.db, rawBuildId, "Build");
    if (!resolved.ok) {
      return c.json({ error: resolved.message }, resolved.status);
    }
    const loadAllLogs = c.req.query("logs") === "all";
    const detail = await loadBuildDetail(deps.db, resolved.id, logChunkLimit, loadAllLogs, true);
    if (!detail || detail.project.visibility !== "public") {
      return c.json({ error: `Build "${rawBuildId}" was not found.` }, 404);
    }
    const totalBytes = await getBuildLogBytes(deps.db, detail.build.id);
    const chunks = detail.logChunks.map(decodeUiLogChunk);
    const nextChunkId = chunks.length > 0 ? chunks[chunks.length - 1]!.id : 0;
    const payload: UiBuildDetailResponse = {
      project: detail.project,
      jobset: detail.jobset,
      evaluation: detail.evaluation,
      build: detail.build,
      attempts: detail.attempts,
      reproCommand: buildReproCommand({
        flakeRef: detail.evaluation.flakeRef ?? detail.jobset.flakeRef,
        attrPath: detail.build.attrPath,
        drvPath: detail.build.drvPath,
      }),
      shieldUrl: buildShieldUrl({
        projectSlug: detail.project.slug,
        jobsetName: detail.jobset.name,
        attrPath: detail.build.attrPath,
        system: detail.build.system,
      }),
      rawLogUrl: `/build/${encodeURIComponent(detail.build.id)}/log/raw`,
      logs: {
        chunks,
        totalBytes,
        truncated: detail.logsTruncated,
        nextChunkId,
        isTerminal: isTerminalBuildStatus(detail.build.status),
      },
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/jobs/:project/:jobset/*", async (c) => {
    const parsed = parseJobWildcardPath(c.req.url);
    if (!parsed) {
      return c.json({ error: "Job path is invalid." }, 404);
    }
    const system = parseOptionalQuery(c.req.query("system"));
    const project = await getProjectBySlug(deps.db, parsed.projectSlug);
    if (!project || project.visibility !== "public") {
      return c.json({ error: `Project "${parsed.projectSlug}" was not found.` }, 404);
    }
    const jobset = await getJobset(deps.db, project.id, parsed.jobsetName);
    if (!jobset) {
      return c.json(
        { error: `Jobset "${parsed.projectSlug}/${parsed.jobsetName}" was not found.` },
        404,
      );
    }
    const detail = await loadJobHistory(deps.db, {
      projectId: project.id,
      jobsetId: jobset.id,
      jobAttrPath: parsed.attrPath,
      system,
    });
    if (detail.availableSystems.length === 0) {
      return c.json(
        {
          error: `Job "${parsed.projectSlug}/${parsed.jobsetName}/${parsed.attrPath}" was not found.`,
        },
        404,
      );
    }
    const outputsSource =
      detail.latest && detail.latest.build.outputs.length > 0
        ? detail.latest
        : detail.latestFinished;
    const payload: UiJobHistoryResponse = {
      project,
      jobset,
      attrPath: parsed.attrPath,
      selectedSystem: system ?? null,
      availableSystems: detail.availableSystems,
      reproCommand: buildReproCommand({
        flakeRef: detail.latest?.evaluation.flakeRef ?? jobset.flakeRef,
        attrPath: parsed.attrPath,
        drvPath: detail.latest?.build.drvPath ?? null,
      }),
      shieldUrl: buildShieldUrl({
        projectSlug: project.slug,
        jobsetName: jobset.name,
        attrPath: parsed.attrPath,
        system: system ?? null,
      }),
      latestBuild: detail.latest,
      latestFinishedBuild: detail.latestFinished,
      latestOutputs: outputsSource?.build.outputs ?? [],
      history: detail.history,
    };
    return c.json(payload);
  });

  app.get("/api/v1/ui/pipelines", async (c) => {
    const limit = parsePositiveLimit(c.req.query("limit"), defaultPipelinesLimit);
    if (limit === null) {
      return c.json({ error: "Query parameter 'limit' must be a positive integer." }, 400);
    }
    const rawCursor = c.req.query("cursor");
    const cursor =
      rawCursor !== undefined && rawCursor.length > 0 ? parseEvalCursor(rawCursor) : null;
    if (rawCursor !== undefined && rawCursor.length > 0 && cursor === null) {
      return c.json({ error: "Query parameter 'cursor' is malformed." }, 400);
    }
    const rawStatus = parseOptionalQuery(c.req.query("status"));
    if (rawStatus !== undefined && !validEvalStatuses.has(rawStatus)) {
      return c.json({ error: `Invalid pipeline status "${rawStatus}".` }, 400);
    }
    const payload: UiPipelinesResponse = await listPublicPipelines(deps.db, {
      q: (c.req.query("q") ?? "").trim(),
      status: (rawStatus as EvaluationStatus | undefined) ?? null,
      limit,
      cursor,
    });
    return c.json(payload);
  });

  app.get("/api/v1/ui/infrastructure", async (c) => {
    const providerIds = deps.config.providers.map((entry) => entry.id);
    const [activeAttempts, cooldownsById, resourceLedger] = await Promise.all([
      loadActiveAttempts(deps.db, 50),
      loadActiveProviderCooldowns(deps.db, providerIds),
      loadPublicResourceLedger(deps.db),
    ]);
    const payload: UiInfrastructureResponse = {
      activeAttempts,
      providers: buildSanitizedProviders(deps.config, envLookup, cooldownsById),
      caches: buildSanitizedCaches(deps.config, envLookup),
      resourceLedger,
    };
    return c.json(payload);
  });

  return app;
}
