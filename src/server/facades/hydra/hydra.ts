import { Hono, type Context } from "hono";
import type { SqlDatabase } from "../../db/database.ts";
import { getJobset, getProjectBySlug, listJobsetsForProject } from "../../db/repository.ts";
import type { Evaluation } from "../../../shared/protocol.ts";
import { encodePathSegment } from "../../ui/html.ts";
import {
  renderBuildView,
  renderDashboardView,
  renderErrorView,
  renderEvaluationView,
  renderJobsetEvalsView,
  renderJobsetView,
  renderProjectView,
  type ViewConfig,
} from "../../ui/views.ts";
import {
  diffEvaluations,
  diffFlakeLocks,
  parseFlakeLock,
  toHydraBuild,
  toHydraEval,
  toHydraJobset,
  toHydraProject,
  type FlakeLock,
} from "./diff.ts";
import {
  findLatestJobBuild,
  listEvaluationsForJobsetPaginated,
  loadBuildDetail,
  loadBuildRefsForEvalIds,
  loadDashboardData,
  loadEvaluationDetail,
  loadJobsetCounts,
  loadJobsetCountsForProject,
  loadProjectEvaluations,
  parseEvalCursor,
} from "./queries.ts";

export interface HydraRouteDeps {
  db: SqlDatabase;
  cssPath?: string;
  instanceName?: string;
  logChunkLimit?: number;
  loadFlakeLock?: (evaluation: Evaluation) => Promise<FlakeLock | string | null>;
}

const defaultEvalLimit = 20;
const maxEvalLimit = 100;
const defaultLogChunkLimit = 200;

function parseQuality(part: string): number {
  const segments = part.split(";").slice(1);
  for (const segment of segments) {
    const trimmed = segment.trim().toLowerCase();
    if (trimmed.startsWith("q=")) {
      const value = Number(trimmed.slice(2));
      if (Number.isFinite(value) && value >= 0 && value <= 1) {
        return value;
      }
      return 0;
    }
  }
  return 1;
}

function wantsJson(c: Context): boolean {
  const format = c.req.query("format");
  if (format === "json") {
    return true;
  }
  if (format === "html") {
    return false;
  }
  const accept = c.req.header("accept");
  if (!accept) {
    return false;
  }
  let jsonQuality = 0;
  let htmlQuality = 0;
  for (const rawRange of accept.split(",")) {
    const range = rawRange.trim().toLowerCase();
    const mediaType = range.split(";")[0]?.trim() ?? "";
    const quality = parseQuality(range);
    if (mediaType === "application/json") {
      jsonQuality = Math.max(jsonQuality, quality);
    } else if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      htmlQuality = Math.max(htmlQuality, quality);
    }
  }
  return jsonQuality > 0 && jsonQuality >= htmlQuality;
}

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parsePositiveLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw.length === 0) {
    return defaultEvalLimit;
  }
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code < 48 || code > 57) {
      return null;
    }
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return Math.min(value, maxEvalLimit);
}

function respondNotFound(c: Context, viewConfig: ViewConfig, message: string): Response {
  c.header("Vary", "Accept");
  if (wantsJson(c)) {
    return c.json({ error: message }, 404);
  }
  return c.html(renderErrorView(viewConfig, "Not found", message), 404);
}

function respondBadRequest(c: Context, viewConfig: ViewConfig, message: string): Response {
  c.header("Vary", "Accept");
  if (wantsJson(c)) {
    return c.json({ error: message }, 400);
  }
  return c.html(renderErrorView(viewConfig, "Bad request", message), 400);
}

export function createHydraRoutes(deps: HydraRouteDeps): Hono {
  const app = new Hono();
  const viewConfig: ViewConfig = {
    instanceName: deps.instanceName ?? "unici",
    cssPath: deps.cssPath ?? "/styles.css",
  };
  const logChunkLimit = deps.logChunkLimit ?? defaultLogChunkLimit;

  app.get("/", async (c) => {
    const data = await loadDashboardData(deps.db);
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json({
        projects: data.projects.map((row) => row.project.slug),
        recentEvaluations: data.recentEvaluations.map((entry) => ({
          id: entry.evaluation.id,
          project: entry.projectSlug,
          jobset: entry.jobsetName,
          commitSha: entry.evaluation.commitSha,
          status: entry.evaluation.status,
          counts: entry.buildCounts,
          startedAt: entry.evaluation.startedAt,
        })),
        activeAttempts: data.activeAttempts.map((item) => ({
          attemptId: item.attempt.id,
          buildId: item.attempt.buildId,
          attemptNo: item.attempt.attemptNo,
          providerId: item.attempt.providerId,
          status: item.attempt.status,
          project: item.projectSlug,
          jobset: item.jobsetName,
          attrPath: item.attrPath,
        })),
      });
    }
    return c.html(renderDashboardView(viewConfig, data));
  });

  app.get("/project/:project", async (c) => {
    const slug = decodeParam(c.req.param("project"));
    const project = await getProjectBySlug(deps.db, slug);
    if (!project || project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Project "${slug}" was not found.`);
    }
    const jobsets = await listJobsetsForProject(deps.db, project.id);
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json(toHydraProject(project, jobsets));
    }
    const [countsByJobset, recentEvaluations] = await Promise.all([
      loadJobsetCountsForProject(deps.db, project.id),
      loadProjectEvaluations(deps.db, project.id, 15),
    ]);
    const jobsetCounts = jobsets.map((jobset) => ({
      jobset,
      counts: countsByJobset.get(jobset.id) ?? {
        evalCount: 0,
        scheduledCount: 0,
        succeededCount: 0,
        failedCount: 0,
        lastCheckedAtMs: null,
      },
    }));
    return c.html(renderProjectView(viewConfig, project, jobsetCounts, recentEvaluations));
  });

  app.get("/jobset/:project/:jobset", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Project "${projectSlug}" was not found.`);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNotFound(c, viewConfig, `Jobset "${projectSlug}/${jobsetName}" was not found.`);
    }
    const counts = await loadJobsetCounts(deps.db, jobset.id);
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json(toHydraJobset(project, jobset, counts));
    }
    const page = await listEvaluationsForJobsetPaginated(deps.db, {
      jobsetId: jobset.id,
      limit: 15,
      cursor: null,
    });
    return c.html(renderJobsetView(viewConfig, project, jobset, counts, page.items));
  });

  app.get("/jobset/:project/:jobset/evals", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const limit = parsePositiveLimit(c.req.query("limit"));
    if (limit === null) {
      return respondBadRequest(
        c,
        viewConfig,
        "Query parameter 'limit' must be a positive integer.",
      );
    }
    const rawCursor = c.req.query("cursor");
    const cursor =
      rawCursor !== undefined && rawCursor.length > 0 ? parseEvalCursor(rawCursor) : null;
    if (rawCursor !== undefined && rawCursor.length > 0 && cursor === null) {
      return respondBadRequest(c, viewConfig, "Query parameter 'cursor' is malformed.");
    }
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Project "${projectSlug}" was not found.`);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNotFound(c, viewConfig, `Jobset "${projectSlug}/${jobsetName}" was not found.`);
    }
    const page = await listEvaluationsForJobsetPaginated(deps.db, {
      jobsetId: jobset.id,
      limit,
      cursor,
    });
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      const basePath = `/jobset/${encodePathSegment(project.slug)}/${encodePathSegment(jobset.name)}/evals`;
      const buildRefsByEval = await loadBuildRefsForEvalIds(
        deps.db,
        page.items.map((entry) => entry.evaluation.id),
      );
      const evals = page.items.map((entry) =>
        toHydraEval(entry.evaluation, buildRefsByEval.get(entry.evaluation.id) ?? [], null),
      );
      return c.json({
        evals,
        first: `${basePath}?limit=${limit}`,
        ...(page.nextCursor !== null
          ? { next: `${basePath}?limit=${limit}&cursor=${encodeURIComponent(page.nextCursor)}` }
          : {}),
      });
    }
    return c.html(
      renderJobsetEvalsView(viewConfig, project, jobset, page.items, {
        limit,
        currentCursor: rawCursor ?? null,
        nextCursor: page.nextCursor,
      }),
    );
  });

  app.get("/eval/:id", async (c) => {
    const evalId = decodeParam(c.req.param("id"));
    const detail = await loadEvaluationDetail(deps.db, evalId);
    if (!detail || detail.project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Evaluation "${evalId}" was not found.`);
    }
    const [currentRawLock, previousRawLock] = deps.loadFlakeLock
      ? await Promise.all([
          deps.loadFlakeLock(detail.evaluation),
          detail.previousEvaluation
            ? deps.loadFlakeLock(detail.previousEvaluation)
            : Promise.resolve(null),
        ])
      : [null, null];
    const currentLock = parseFlakeLock(currentRawLock);
    const flakeLockDiff = detail.previousEvaluation
      ? diffFlakeLocks(previousRawLock, currentLock)
      : null;
    const diff = diffEvaluations(detail.previousBuilds, detail.builds);
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      const hydraEval = toHydraEval(detail.evaluation, detail.builds, currentLock);
      return c.json({
        ...hydraEval,
        evaluationId: detail.evaluation.id,
        project: detail.project.slug,
        jobset: detail.jobset.name,
        commitSha: detail.evaluation.commitSha,
        runSeq: detail.evaluation.runSeq,
        status: detail.evaluation.status,
        trustTier: detail.evaluation.trustTier,
        evalError: detail.evaluation.evalError,
        previousEvaluationId: detail.previousEvaluation?.id ?? null,
        diff: {
          newlyFailing: diff.newlyFailing.map((entry) => ({
            id: entry.build.id,
            attrPath: entry.build.attrPath,
            system: entry.build.system,
            status: entry.build.status,
            previousStatus: entry.previousStatus,
          })),
          newlySucceeding: diff.newlySucceeding.map((entry) => ({
            id: entry.build.id,
            attrPath: entry.build.attrPath,
            system: entry.build.system,
            status: entry.build.status,
            previousStatus: entry.previousStatus,
          })),
          stillFailing: diff.stillFailing.map((entry) => ({
            id: entry.build.id,
            attrPath: entry.build.attrPath,
            system: entry.build.system,
            status: entry.build.status,
            previousStatus: entry.previousStatus,
          })),
          cached: diff.cached.map((build) => build.id),
          succeeded: diff.succeeded.map((build) => build.id),
          running: diff.running.map((build) => build.id),
          queued: diff.queued.map((build) => build.id),
          blocked: diff.blocked.map((build) => build.id),
          added: diff.added.map((build) => build.id),
          removed: diff.removed.map((build) => build.id),
        },
        flakeLockDiff,
      });
    }
    return c.html(renderEvaluationView(viewConfig, detail, diff, flakeLockDiff));
  });

  app.get("/build/:id", async (c) => {
    const buildId = decodeParam(c.req.param("id"));
    const detail = await loadBuildDetail(deps.db, buildId, logChunkLimit);
    if (!detail || detail.project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Build "${buildId}" was not found.`);
    }
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json(toHydraBuild(detail.build, detail.project, detail.jobset, detail.attempts));
    }
    return c.html(renderBuildView(viewConfig, detail));
  });

  const handleLatestJob = async (
    c: Context,
    rawProject: string,
    rawJobset: string,
    rawJob: string,
    finishedOnly: boolean,
  ): Promise<Response> => {
    const projectSlug = decodeParam(rawProject);
    const jobsetName = decodeParam(rawJobset);
    const jobAttrPath = decodeParam(rawJob);
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Project "${projectSlug}" was not found.`);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNotFound(c, viewConfig, `Jobset "${projectSlug}/${jobsetName}" was not found.`);
    }
    const found = await findLatestJobBuild(deps.db, {
      projectId: project.id,
      jobsetId: jobset.id,
      jobAttrPath,
      finishedOnly,
    });
    if (!found) {
      return respondNotFound(
        c,
        viewConfig,
        `No ${finishedOnly ? "finished " : ""}build found for "${projectSlug}/${jobsetName}/${jobAttrPath}".`,
      );
    }
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json(toHydraBuild(found.build, project, jobset, found.attempts));
    }
    return c.redirect(`/build/${encodePathSegment(found.build.id)}`, 302);
  };

  app.get("/job/:project/:jobset/:job/latest", (c) =>
    handleLatestJob(c, c.req.param("project"), c.req.param("jobset"), c.req.param("job"), false),
  );
  app.get("/job/:project/:jobset/:job/latest-finished", (c) =>
    handleLatestJob(c, c.req.param("project"), c.req.param("jobset"), c.req.param("job"), true),
  );

  return app;
}
