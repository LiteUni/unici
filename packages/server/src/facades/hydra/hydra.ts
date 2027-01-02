import { Hono, type Context } from "hono";
import type { Evaluation } from "@unici/shared";
import type { SqlDatabase } from "../../db/database.ts";
import {
  getJobset,
  getProjectBySlug,
  listJobsetsForProject,
  resolveBuildId,
  resolveEvaluationId,
} from "../../db/repository.ts";
import { respondSpaHtml, type SpaHtmlLoader } from "../../http/spa.ts";
import {
  diffEvaluations,
  toHydraBuild,
  toHydraEval,
  toHydraJobset,
  toHydraProject,
  type FlakeLock,
} from "./diff.ts";
import {
  decodeParam,
  parseOptionalQuery,
  parsePositiveLimit,
  resolveEntityId,
  respondNegotiatedError,
  wantsJson,
} from "./negotiation.ts";
import {
  findLatestJobBuild,
  hasJobBuild,
  listEvaluationsForJobsetPaginated,
  loadBuildDetail,
  loadBuildRefsForEvalIds,
  loadDashboardData,
  loadEvaluationDetail,
  loadJobHistory,
  loadJobsetCounts,
  loadJobsetCountsForProject,
  loadJobsetShieldStatus,
  loadJobShieldStatus,
  loadLatestFinishedBuilds,
  loadPublicBuildForLogs,
  loadPublicEvaluationExists,
  parseEvalCursor,
  readNextLogStreamBatch,
  resolveEvaluationFlakeLocks,
} from "./queries/index.ts";
import { respondShield } from "./shields.ts";

export interface HydraRouteDeps {
  db: SqlDatabase;
  instanceName?: string;
  logChunkLimit?: number;
  loadSpaHtml?: SpaHtmlLoader;
  loadFlakeLock?: (evaluation: Evaluation) => Promise<FlakeLock | string | null>;
  deferDbClose?: (done: Promise<unknown>) => void;
}

const defaultEvalLimit = 20;
const defaultLatestBuildsLimit = 10;
const defaultLogChunkLimit = 200;

function streamBuildLog(
  db: SqlDatabase,
  buildId: string,
  method: string,
  deferDbClose?: (done: Promise<unknown>) => void,
): Response {
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
  if (method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  let afterId = 0;
  let done = false;
  let resolveDone!: () => void;
  const completed = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finish = () => {
    if (!done) {
      done = true;
      resolveDone();
    }
  };
  deferDbClose?.(completed);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      try {
        const { logChunks, hasMore } = await readNextLogStreamBatch(db, {
          buildId,
          afterId,
        });
        if (done) {
          return;
        }
        if (logChunks.length === 0) {
          finish();
          controller.close();
          return;
        }
        for (const chunk of logChunks) {
          if (chunk.payload.byteLength > 0) {
            controller.enqueue(chunk.payload);
          }
          afterId = chunk.id;
        }
        if (!hasMore) {
          finish();
          controller.close();
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel() {
      finish();
    },
  });
  return new Response(stream, {
    status: 200,
    headers,
  });
}

function parseJobRoutePath(requestUrl: string): {
  projectSlug: string;
  jobsetName: string;
  jobAttrPath: string;
  action: "history" | "latest" | "latest-finished" | "shield";
} | null {
  const prefix = "/job/";
  const { pathname } = new URL(requestUrl);
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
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
  let tail = rest.slice(secondSlash + 1);
  let action: "history" | "latest" | "latest-finished" | "shield" = "history";
  for (const suffix of ["/latest-finished", "/latest", "/shield"] as const) {
    if (tail.endsWith(suffix)) {
      action = suffix.slice(1) as "latest" | "latest-finished" | "shield";
      tail = tail.slice(0, -suffix.length);
      break;
    }
  }
  const jobAttrPath = decodeParam(tail);
  if (!projectSlug || !jobsetName || !jobAttrPath) {
    return null;
  }
  return { projectSlug, jobsetName, jobAttrPath, action };
}

export function createHydraRoutes(deps: HydraRouteDeps): Hono {
  const app = new Hono();
  const logChunkLimit = deps.logChunkLimit ?? defaultLogChunkLimit;

  app.get("/", async (c) => {
    c.header("Vary", "Accept");
    if (!wantsJson(c)) {
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const data = await loadDashboardData(deps.db);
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
  });

  app.get("/project/:project", async (c) => {
    const slug = decodeParam(c.req.param("project"));
    const project = await getProjectBySlug(deps.db, slug);
    if (!project || project.visibility !== "public") {
      return respondNegotiatedError(c, deps.loadSpaHtml, 404, `Project "${slug}" was not found.`);
    }
    c.header("Vary", "Accept");
    if (!wantsJson(c)) {
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const jobsets = await listJobsetsForProject(deps.db, project.id);
    return c.json(toHydraProject(project, jobsets));
  });

  app.get("/jobset/:project/:jobset", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Project "${projectSlug}" was not found.`,
      );
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Jobset "${projectSlug}/${jobsetName}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    if (!wantsJson(c)) {
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const counts = await loadJobsetCounts(deps.db, jobset.id);
    return c.json(toHydraJobset(project, jobset, counts));
  });

  app.get("/jobset/:project/:jobset/shield", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return c.text("Not found", 404);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return c.text("Not found", 404);
    }
    const status = await loadJobsetShieldStatus(deps.db, jobset.id);
    return respondShield(`${project.slug}/${jobset.name}`, status);
  });

  app.get("/jobset/:project/:jobset/evals", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const limit = parsePositiveLimit(c.req.query("limit"), defaultEvalLimit);
    if (limit === null) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        400,
        "Query parameter 'limit' must be a positive integer.",
      );
    }
    const rawCursor = c.req.query("cursor");
    const cursor =
      rawCursor !== undefined && rawCursor.length > 0 ? parseEvalCursor(rawCursor) : null;
    if (rawCursor !== undefined && rawCursor.length > 0 && cursor === null) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        400,
        "Query parameter 'cursor' is malformed.",
      );
    }
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Project "${projectSlug}" was not found.`,
      );
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Jobset "${projectSlug}/${jobsetName}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    if (!wantsJson(c)) {
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const page = await listEvaluationsForJobsetPaginated(deps.db, {
      jobsetId: jobset.id,
      limit,
      cursor,
    });
    const basePath = `/jobset/${encodeURIComponent(project.slug)}/${encodeURIComponent(jobset.name)}/evals`;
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
  });

  app.get("/api/jobsets", async (c) => {
    const projectSlug = parseOptionalQuery(c.req.query("project"));
    if (projectSlug === undefined) {
      return c.json({ error: "Query parameter 'project' is required." }, 400);
    }
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return c.json({ error: `Project "${projectSlug}" was not found.` }, 404);
    }
    const [jobsets, countsByJobset] = await Promise.all([
      listJobsetsForProject(deps.db, project.id),
      loadJobsetCountsForProject(deps.db, project.id),
    ]);
    return c.json(
      jobsets.map((jobset) =>
        toHydraJobset(
          project,
          jobset,
          countsByJobset.get(jobset.id) ?? {
            evalCount: 0,
            scheduledCount: 0,
            succeededCount: 0,
            failedCount: 0,
            lastCheckedAtMs: null,
          },
        ),
      ),
    );
  });

  app.get("/api/latestbuilds", async (c) => {
    const limit = parsePositiveLimit(c.req.query("nr"), defaultLatestBuildsLimit);
    if (limit === null) {
      return c.json({ error: "Query parameter 'nr' must be a positive integer." }, 400);
    }
    const items = await loadLatestFinishedBuilds(deps.db, {
      limit,
      projectSlug: parseOptionalQuery(c.req.query("project")),
      jobsetName: parseOptionalQuery(c.req.query("jobset")),
      jobAttrPath: parseOptionalQuery(c.req.query("job")),
      system: parseOptionalQuery(c.req.query("system")),
    });
    return c.json(
      items.map((item) =>
        toHydraBuild(item.build, item.project, item.jobset, item.attempts, item.evaluationHydraId),
      ),
    );
  });

  app.get("/eval/:id", async (c) => {
    const rawEvalId = decodeParam(c.req.param("id"));
    const resolved = await resolveEntityId(resolveEvaluationId, deps.db, rawEvalId, "Evaluation");
    if (!resolved.ok) {
      return respondNegotiatedError(c, deps.loadSpaHtml, resolved.status, resolved.message);
    }
    if (!wantsJson(c)) {
      const exists = await loadPublicEvaluationExists(deps.db, resolved.id);
      if (!exists) {
        return respondNegotiatedError(
          c,
          deps.loadSpaHtml,
          404,
          `Evaluation "${rawEvalId}" was not found.`,
        );
      }
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const detail = await loadEvaluationDetail(deps.db, resolved.id);
    if (!detail || detail.project.visibility !== "public") {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Evaluation "${rawEvalId}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    const { currentLock, flakeLockDiff } = await resolveEvaluationFlakeLocks(
      detail.evaluation,
      detail.previousEvaluation,
      deps.loadFlakeLock,
    );
    const diff = diffEvaluations(detail.previousBuilds, detail.builds);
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
  });

  const handleBuildLog = async (c: Context, rawParam: string): Promise<Response> => {
    const rawBuildId = decodeParam(rawParam);
    const resolved = await resolveEntityId(resolveBuildId, deps.db, rawBuildId, "Build");
    if (!resolved.ok) {
      return c.text(resolved.message, resolved.status);
    }
    const publicBuild = await loadPublicBuildForLogs(deps.db, resolved.id);
    if (!publicBuild) {
      return c.text(`Build "${rawBuildId}" was not found.`, 404);
    }
    return streamBuildLog(deps.db, publicBuild.id, c.req.method, deps.deferDbClose);
  };

  app.get("/build/:id/log/raw", (c) => handleBuildLog(c, c.req.param("id")));
  app.get("/build/:id/log", (c) => handleBuildLog(c, c.req.param("id")));
  app.get("/build/:id/nixlog/:step", (c) => handleBuildLog(c, c.req.param("id")));

  app.get("/build/:id", async (c) => {
    const rawBuildId = decodeParam(c.req.param("id"));
    const resolved = await resolveEntityId(resolveBuildId, deps.db, rawBuildId, "Build");
    if (!resolved.ok) {
      return respondNegotiatedError(c, deps.loadSpaHtml, resolved.status, resolved.message);
    }
    const jsonRequested = wantsJson(c);
    if (!jsonRequested) {
      const publicBuild = await loadPublicBuildForLogs(deps.db, resolved.id);
      if (!publicBuild) {
        return respondNegotiatedError(
          c,
          deps.loadSpaHtml,
          404,
          `Build "${rawBuildId}" was not found.`,
        );
      }
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const detail = await loadBuildDetail(deps.db, resolved.id, logChunkLimit, false, false);
    if (!detail || detail.project.visibility !== "public") {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Build "${rawBuildId}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    return c.json(
      toHydraBuild(
        detail.build,
        detail.project,
        detail.jobset,
        detail.attempts,
        detail.evaluation.hydraId,
      ),
    );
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
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Project "${projectSlug}" was not found.`,
      );
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Jobset "${projectSlug}/${jobsetName}" was not found.`,
      );
    }
    const found = await findLatestJobBuild(deps.db, {
      projectId: project.id,
      jobsetId: jobset.id,
      jobAttrPath,
      finishedOnly,
      system: parseOptionalQuery(c.req.query("system")),
    });
    if (!found) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `No ${finishedOnly ? "finished " : ""}build found for "${projectSlug}/${jobsetName}/${jobAttrPath}".`,
      );
    }
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
      return c.json(
        toHydraBuild(found.build, project, jobset, found.attempts, found.evaluationHydraId),
      );
    }
    return c.redirect(`/build/${encodeURIComponent(found.build.id)}`, 302);
  };

  app.get("/job/:project/:jobset/*", async (c) => {
    const parsed = parseJobRoutePath(c.req.url);
    if (!parsed) {
      return respondNegotiatedError(c, deps.loadSpaHtml, 404, "Job path is invalid.");
    }
    const { projectSlug, jobsetName, jobAttrPath, action } = parsed;
    if (action === "latest" || action === "latest-finished") {
      return handleLatestJob(c, projectSlug, jobsetName, jobAttrPath, action === "latest-finished");
    }
    if (action === "shield") {
      const project = await getProjectBySlug(deps.db, projectSlug);
      if (!project || project.visibility !== "public") {
        return c.text("Not found", 404);
      }
      const jobset = await getJobset(deps.db, project.id, jobsetName);
      if (!jobset) {
        return c.text("Not found", 404);
      }
      const status = await loadJobShieldStatus(deps.db, {
        projectId: project.id,
        jobsetId: jobset.id,
        jobAttrPath,
        system: parseOptionalQuery(c.req.query("system")),
      });
      return respondShield(jobAttrPath, status);
    }

    const system = parseOptionalQuery(c.req.query("system"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Project "${projectSlug}" was not found.`,
      );
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Jobset "${projectSlug}/${jobsetName}" was not found.`,
      );
    }
    if (!wantsJson(c)) {
      const exists = await hasJobBuild(deps.db, {
        projectId: project.id,
        jobsetId: jobset.id,
        jobAttrPath,
      });
      if (!exists) {
        return respondNegotiatedError(
          c,
          deps.loadSpaHtml,
          404,
          `Job "${projectSlug}/${jobsetName}/${jobAttrPath}" was not found.`,
        );
      }
      return respondSpaHtml(c, deps.loadSpaHtml, 200);
    }
    const detail = await loadJobHistory(deps.db, {
      projectId: project.id,
      jobsetId: jobset.id,
      jobAttrPath,
      system,
    });
    if (detail.availableSystems.length === 0) {
      return respondNegotiatedError(
        c,
        deps.loadSpaHtml,
        404,
        `Job "${projectSlug}/${jobsetName}/${jobAttrPath}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    return c.json({
      project: project.slug,
      jobset: jobset.name,
      job: jobAttrPath,
      latest: detail.latest
        ? toHydraBuild(
            detail.latest.build,
            project,
            jobset,
            detail.latest.attempts,
            detail.latest.evaluation.hydraId,
          )
        : null,
      history: detail.history.map((entry) =>
        toHydraBuild(entry.build, project, jobset, entry.attempts, entry.evaluation.hydraId),
      ),
    });
  });

  return app;
}
