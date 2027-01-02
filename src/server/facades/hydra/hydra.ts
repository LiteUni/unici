import { Hono, type Context } from "hono";
import { isAsciiDigits } from "../../../shared/hydra-id.ts";
import type { Evaluation } from "../../../shared/protocol.ts";
import type { SqlDatabase } from "../../db/database.ts";
import {
  getJobset,
  getProjectBySlug,
  listJobsetsForProject,
  readLogChunks,
  resolveBuildId,
  resolveEvaluationId,
} from "../../db/repository.ts";
import { encodePathSegment, escapeHtml } from "../../ui/html.ts";
import {
  renderBuildView,
  renderDashboardView,
  renderErrorView,
  renderEvaluationView,
  renderJobHistoryView,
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
  loadJobHistory,
  loadJobsetCounts,
  loadJobsetCountsForProject,
  loadJobsetMatrix,
  loadJobsetShieldStatus,
  loadJobShieldStatus,
  loadLatestFinishedBuilds,
  loadProjectEvaluations,
  loadPublicBuildForLogs,
  parseEvalCursor,
  type BuildFilterStatus,
  type JobFilterParams,
  type ShieldStatus,
} from "./queries.ts";

export interface HydraRouteDeps {
  db: SqlDatabase;
  cssPath?: string;
  instanceName?: string;
  logChunkLimit?: number;
  loadFlakeLock?: (evaluation: Evaluation) => Promise<FlakeLock | string | null>;
}

const defaultEvalLimit = 20;
const defaultLatestBuildsLimit = 10;
const maxEvalLimit = 100;
const defaultLogChunkLimit = 200;
// Cap per-query chunk counts because attemptComplete allows 1 MiB chunks and D1 caps results at 50 MB
const logStreamBatchSize = 25;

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

function parsePositiveLimit(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  if (!isAsciiDigits(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return Math.min(value, maxEvalLimit);
}

function parseOptionalQuery(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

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

function isAmbiguousHydraIdError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Ambiguous Hydra numeric id ");
}

async function resolveEntityId(
  resolver: (db: SqlDatabase, rawId: string) => Promise<string | null>,
  db: SqlDatabase,
  rawId: string,
  entityLabel: string,
): Promise<{ ok: true; id: string } | { ok: false; status: 404 | 409; message: string }> {
  try {
    const id = await resolver(db, rawId);
    if (!id) {
      return { ok: false, status: 404, message: `${entityLabel} "${rawId}" was not found.` };
    }
    return { ok: true, id };
  } catch (error) {
    if (isAmbiguousHydraIdError(error)) {
      return {
        ok: false,
        status: 409,
        message: `${entityLabel} numeric id "${rawId}" is ambiguous.`,
      };
    }
    throw error;
  }
}

function stripXmlInvalidControls(input: string): string {
  let result = "";
  let lastIndex = 0;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    const isInvalid =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f);
    if (isInvalid) {
      result += input.slice(lastIndex, index);
      lastIndex = index + 1;
    }
  }
  return lastIndex === 0 ? input : result + input.slice(lastIndex);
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

function respondConflict(c: Context, viewConfig: ViewConfig, message: string): Response {
  c.header("Vary", "Accept");
  if (wantsJson(c)) {
    return c.json({ error: message }, 409);
  }
  return c.html(renderErrorView(viewConfig, "Conflict", message), 409);
}

const shieldColorByStatus: Record<ShieldStatus, string> = {
  passing: "#15803d",
  failing: "#b91c1c",
  running: "#1d4ed8",
  unknown: "#475569",
};

function renderShieldSvg(label: string, status: ShieldStatus): string {
  const labelText = label.length > 0 ? label : "status";
  const statusText = status;
  const labelWidth = Math.max(44, Math.round(labelText.length * 6.8 + 14));
  const statusWidth = Math.max(54, Math.round(statusText.length * 6.8 + 14));
  const totalWidth = labelWidth + statusWidth;
  const labelX = (labelWidth / 2).toFixed(1);
  const statusX = (labelWidth + statusWidth / 2).toFixed(1);
  const escapedLabel = escapeHtml(stripXmlInvalidControls(labelText));
  const escapedStatus = escapeHtml(statusText);
  const statusColor = shieldColorByStatus[status];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapedLabel}: ${escapedStatus}">`,
    `<title>${escapedLabel}: ${escapedStatus}</title>`,
    `<rect width="${labelWidth}" height="20" fill="#334155"/>`,
    `<rect x="${labelWidth}" width="${statusWidth}" height="20" fill="${statusColor}"/>`,
    `<g fill="#ffffff" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="11">`,
    `<text x="${labelX}" y="14">${escapedLabel}</text>`,
    `<text x="${statusX}" y="14">${escapedStatus}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}

function respondShield(label: string, status: ShieldStatus): Response {
  return new Response(renderShieldSvg(label, status), {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function streamBuildLog(db: SqlDatabase, buildId: string): Response {
  let afterId = 0;
  let done = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) {
        controller.close();
        return;
      }
      const chunks = await readLogChunks(db, {
        buildId,
        afterId,
        limit: logStreamBatchSize,
      });
      if (chunks.length === 0) {
        done = true;
        controller.close();
        return;
      }
      for (const chunk of chunks) {
        if (chunk.payload.byteLength > 0) {
          controller.enqueue(chunk.payload);
        }
        afterId = chunk.id;
      }
      if (chunks.length < logStreamBatchSize) {
        done = true;
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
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
    const rawTab = c.req.query("tab");
    const filter = parseJobFilterParams(c);
    if (rawTab === "evals") {
      const page = await listEvaluationsForJobsetPaginated(deps.db, {
        jobsetId: jobset.id,
        limit: 15,
        cursor: null,
      });
      return c.html(
        renderJobsetView(viewConfig, project, jobset, counts, {
          activeTab: "evals",
          evaluations: page.items,
          matrix: null,
          filter,
        }),
      );
    }
    const matrix = await loadJobsetMatrix(deps.db, {
      jobsetId: jobset.id,
      filter,
    });
    const activeTab =
      rawTab === "jobs" ? "jobs" : matrix.totalUnfilteredRows > 0 ? "jobs" : "evals";
    const evaluations =
      activeTab === "evals"
        ? (
            await listEvaluationsForJobsetPaginated(deps.db, {
              jobsetId: jobset.id,
              limit: 15,
              cursor: null,
            })
          ).items
        : [];
    return c.html(
      renderJobsetView(viewConfig, project, jobset, counts, {
        activeTab,
        evaluations,
        matrix,
        filter,
      }),
    );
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
      return resolved.status === 409
        ? respondConflict(c, viewConfig, resolved.message)
        : respondNotFound(c, viewConfig, resolved.message);
    }
    const detail = await loadEvaluationDetail(deps.db, resolved.id);
    if (!detail || detail.project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Evaluation "${rawEvalId}" was not found.`);
    }
    const resolveFlakeLock = (evaluation: Evaluation): Promise<FlakeLock | string | null> =>
      evaluation.flakeLock !== null && evaluation.flakeLock !== undefined
        ? Promise.resolve(evaluation.flakeLock)
        : deps.loadFlakeLock
          ? deps.loadFlakeLock(evaluation)
          : Promise.resolve(null);
    const [currentRawLock, previousRawLock] = await Promise.all([
      resolveFlakeLock(detail.evaluation),
      detail.previousEvaluation
        ? resolveFlakeLock(detail.previousEvaluation)
        : Promise.resolve(null),
    ]);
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
    const filter = parseJobFilterParams(c);
    return c.html(renderEvaluationView(viewConfig, detail, diff, flakeLockDiff, filter));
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
    return streamBuildLog(deps.db, publicBuild.id);
  };

  app.get("/build/:id/log/raw", (c) => handleBuildLog(c, c.req.param("id")));
  app.get("/build/:id/log", (c) => handleBuildLog(c, c.req.param("id")));
  app.get("/build/:id/nixlog/:step", (c) => handleBuildLog(c, c.req.param("id")));

  app.get("/build/:id", async (c) => {
    const rawBuildId = decodeParam(c.req.param("id"));
    const resolved = await resolveEntityId(resolveBuildId, deps.db, rawBuildId, "Build");
    if (!resolved.ok) {
      return resolved.status === 409
        ? respondConflict(c, viewConfig, resolved.message)
        : respondNotFound(c, viewConfig, resolved.message);
    }
    const jsonRequested = wantsJson(c);
    const loadAllLogs = !jsonRequested && c.req.query("logs") === "all";
    const detail = await loadBuildDetail(
      deps.db,
      resolved.id,
      logChunkLimit,
      loadAllLogs,
      !jsonRequested,
    );
    if (!detail || detail.project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Build "${rawBuildId}" was not found.`);
    }
    c.header("Vary", "Accept");
    if (jsonRequested) {
      return c.json(
        toHydraBuild(
          detail.build,
          detail.project,
          detail.jobset,
          detail.attempts,
          detail.evaluation.hydraId,
        ),
      );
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
      system: parseOptionalQuery(c.req.query("system")),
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
      return c.json(
        toHydraBuild(found.build, project, jobset, found.attempts, found.evaluationHydraId),
      );
    }
    return c.redirect(`/build/${encodePathSegment(found.build.id)}`, 302);
  };

  app.get("/job/:project/:jobset/:job/latest", (c) =>
    handleLatestJob(c, c.req.param("project"), c.req.param("jobset"), c.req.param("job"), false),
  );
  app.get("/job/:project/:jobset/:job/latest-finished", (c) =>
    handleLatestJob(c, c.req.param("project"), c.req.param("jobset"), c.req.param("job"), true),
  );
  app.get("/job/:project/:jobset/:job/shield", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const jobAttrPath = decodeParam(c.req.param("job"));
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
  });
  app.get("/job/:project/:jobset/:job", async (c) => {
    const projectSlug = decodeParam(c.req.param("project"));
    const jobsetName = decodeParam(c.req.param("jobset"));
    const jobAttrPath = decodeParam(c.req.param("job"));
    const system = parseOptionalQuery(c.req.query("system"));
    const project = await getProjectBySlug(deps.db, projectSlug);
    if (!project || project.visibility !== "public") {
      return respondNotFound(c, viewConfig, `Project "${projectSlug}" was not found.`);
    }
    const jobset = await getJobset(deps.db, project.id, jobsetName);
    if (!jobset) {
      return respondNotFound(c, viewConfig, `Jobset "${projectSlug}/${jobsetName}" was not found.`);
    }
    const detail = await loadJobHistory(deps.db, {
      projectId: project.id,
      jobsetId: jobset.id,
      jobAttrPath,
      system,
    });
    if (detail.availableSystems.length === 0) {
      return respondNotFound(
        c,
        viewConfig,
        `Job "${projectSlug}/${jobsetName}/${jobAttrPath}" was not found.`,
      );
    }
    c.header("Vary", "Accept");
    if (wantsJson(c)) {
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
    }
    return c.html(renderJobHistoryView(viewConfig, project, jobset, jobAttrPath, system, detail));
  });

  return app;
}
