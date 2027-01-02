import type { Hono } from "hono";
import { spindleTriggerPipelineSchema, type Project } from "@unici/shared";
import {
  addEvalBinding,
  findOrCreateEvaluation,
  listBuildsForEvaluation,
  listEvalBindings,
} from "../../../db/repository.ts";
import { isCallerAuthorizedForRepo } from "../auth.ts";
import {
  collectMultiParam,
  parseJsonBody,
  repoMatchesProject,
  type SpindleContext,
} from "../context.ts";
import { parseRepoIdentifier, type ParsedRepoIdentifier } from "../manifest.ts";
import {
  mapEvaluationToPipelineSummary,
  mapEvaluationToPipelineView,
  parseSlugToRepo,
  type WorkflowBuildItem,
} from "../mapping.ts";
import {
  decodePipelineCursor,
  findEvaluationWithProject,
  listLatestFailureSummaryBatch,
  loadSpindlePipelines,
  type PipelineCursor,
} from "../queries.ts";

const defaultQueryLimit = 30;
const maxQueryLimit = 250;
const maxCommitsFilter = 50;

export function registerPipelineRoutes(app: Hono, ctx: SpindleContext): void {
  const { deps } = ctx;

  app.post("/xrpc/org.tangled.ci.triggerPipeline", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.triggerPipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleTriggerPipelineSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const repo = await ctx.resolveQualifiedRepo(payload.repo.did, payload.repo.name);
    if (!repo) {
      return c.json(
        {
          error: "RepoNotFound",
          message: `Repository ${payload.repo.did}/${payload.repo.name} is not registered`,
        },
        404,
      );
    }
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Caller is not authorized for this repository" },
        403,
      );
    }
    const commitSha = payload.rev ?? payload.ref ?? repo.defaultBranch;
    const { project, jobsetId } = await ctx.ensureProjectAndJobset(
      repo,
      payload.pullRkey ? `pull-${payload.pullRkey}` : "default",
      payload.ref ?? null,
    );
    const forceRetry = payload.inputs?.retry === true;
    const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
      projectId: project.id,
      jobsetId,
      commitSha,
      gitRef: payload.ref ?? null,
      trustTier: payload.pullRkey ? "ephemeral_sandboxed" : "trusted_only",
      retry: forceRetry,
    });
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: evaluation.id,
      pullRkey: payload.pullRkey ?? null,
      externalRef: `manual:${auth.did}`,
    });
    const bindings = await listEvalBindings(deps.db, evaluation.id);
    await deps.onPipelineRequested?.({
      evaluation,
      created,
      project,
      repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
      callerDid: auth.did,
    });
    return c.json({
      pipeline: mapEvaluationToPipelineSummary({
        evaluation,
        projectSlug: project.slug,
        bindings,
        knot: repo.knot,
      }),
      created,
    });
  });

  app.get("/xrpc/org.tangled.ci.queryPipelines", async (c) => {
    if (deps.onCatchupSync) {
      const catchupPromise = deps.onCatchupSync().catch((error) => {
        deps.onCatchupError?.(error);
      });
      if (deps.scheduleBackground) {
        deps.scheduleBackground(catchupPromise);
      } else {
        await catchupPromise;
      }
    }

    const authorizationHeader = c.req.header("authorization");
    let authenticatedDid: string | undefined;
    const repoParam = c.req.query("repo");
    let projectFilterId: string | null = null;
    if (repoParam !== undefined) {
      if (!parseRepoIdentifier(repoParam)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
      const resolvedRepo = await ctx.resolveRepoByParam(repoParam);
      if (!resolvedRepo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      if (!resolvedRepo.project) {
        return c.json({ pipelines: [], total: 0 });
      }
      const access = await ctx.authorizePrivateProjectRead({
        project: resolvedRepo.project,
        authorizationHeader,
        lxm: "org.tangled.ci.queryPipelines",
      });
      if (!access.ok) {
        return c.json({ error: access.error, message: access.message }, access.status);
      }
      projectFilterId = resolvedRepo.project.id;
    } else if (authorizationHeader) {
      const auth = await ctx.authenticate(authorizationHeader, "org.tangled.ci.queryPipelines");
      if (!auth.ok) {
        return c.json({ error: auth.error, message: auth.message }, auth.status);
      }
      authenticatedDid = auth.did;
    }

    const rawLimit = c.req.query("limit");
    let limit = defaultQueryLimit;
    if (rawLimit !== undefined) {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxQueryLimit) {
        return c.json(
          {
            error: "InvalidRequest",
            message: `Query 'limit' must be an integer between 1 and ${maxQueryLimit}`,
          },
          400,
        );
      }
      limit = parsedLimit;
    }

    const rawCursor = c.req.query("cursor");
    let cursorFilter: PipelineCursor | null = null;
    if (rawCursor !== undefined) {
      cursorFilter = decodePipelineCursor(rawCursor);
      if (!cursorFilter) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'cursor' parameter" }, 400);
      }
    }

    const commits = collectMultiParam(c.req.query("commits"), c.req.queries("commits"));
    if (commits.length > maxCommitsFilter) {
      return c.json(
        {
          error: "InvalidRequest",
          message: `Query 'commits' supports at most ${maxCommitsFilter} values`,
        },
        400,
      );
    }
    const triggers = collectMultiParam(c.req.query("triggers"), c.req.queries("triggers"));

    const authCache = new Map<string, boolean>();
    const canViewRow =
      projectFilterId === null && authenticatedDid
        ? async (row: {
            project_slug: string;
            repo_did: string | null;
            forge: Project["forge"];
            visibility: Project["visibility"];
          }): Promise<boolean> => {
            if (row.visibility !== "private") {
              return true;
            }
            const cached = authCache.get(row.project_slug);
            if (cached !== undefined) {
              return cached;
            }
            const parsedRepo = parseSlugToRepo(row.project_slug);
            const declared = ctx.declaredRepos.get(row.project_slug);
            const externalRepo =
              row.forge === "tangled" && deps.getRepo
                ? await deps.getRepo(parsedRepo.did, parsedRepo.name)
                : null;
            const repoDid = row.repo_did ?? externalRepo?.did ?? parsedRepo.did;
            const ownerDid =
              ctx.ownerDidByRepoDid.get(repoDid) ??
              externalRepo?.ownerDid ??
              declared?.ownerDid ??
              (row.forge === "tangled" ? parsedRepo.did : undefined);
            const allowed = isCallerAuthorizedForRepo({
              callerDid: authenticatedDid,
              repoDid,
              ownerDid,
              repoAdmitted: externalRepo?.repoAdmitted ?? row.repo_did !== null,
              collaborators: externalRepo?.collaborators ?? declared?.collaborators,
              adminDids: deps.adminDids,
              admission: deps.config.spindle.admission,
              allowedDids: deps.config.spindle.allowedDids,
            });
            authCache.set(row.project_slug, allowed);
            return allowed;
          }
        : undefined;

    const result = await loadSpindlePipelines({
      db: deps.db,
      projectFilterId,
      publicOnly: projectFilterId === null && !authenticatedDid,
      commits,
      triggers,
      limit,
      cursor: cursorFilter,
      canViewRow,
    });
    return c.json(result);
  });

  app.get("/xrpc/org.tangled.ci.getPipeline", async (c) => {
    const pipelineId = c.req.query("pipeline") ?? c.req.query("id");
    if (!pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'pipeline' query parameter" },
        400,
      );
    }
    const repoParam = c.req.query("repo");
    let parsedRepo: ParsedRepoIdentifier | null = null;
    if (repoParam !== undefined) {
      parsedRepo = parseRepoIdentifier(repoParam);
      if (!parsedRepo) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo ${repoParam}` }, 404);
    }
    const access = await ctx.authorizePrivateProjectRead({
      project: found.project,
      authorizationHeader: c.req.header("authorization"),
      lxm: "org.tangled.ci.getPipeline",
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    const [bindings, builds] = await Promise.all([
      listEvalBindings(deps.db, found.evaluation.id),
      listBuildsForEvaluation(deps.db, found.evaluation.id),
    ]);
    const failureSummaries = await listLatestFailureSummaryBatch(
      deps.db,
      builds.map((build) => build.id),
    );
    const enrichedBuilds: WorkflowBuildItem[] = builds.map((build) => ({
      id: build.id,
      attrPath: build.attrPath,
      system: build.system,
      status: build.status,
      createdAt: build.createdAt,
      finishedAt: build.finishedAt,
      drvPath: build.drvPath,
      nixName: build.nixName,
      isCached: build.isCached,
      error: failureSummaries.get(build.id) ?? null,
      outputs: build.outputs.map((output) => ({ name: output.name, outPath: output.outPath })),
    }));
    return c.json(
      mapEvaluationToPipelineView({
        evaluation: found.evaluation,
        project: found.project,
        bindings,
        builds: enrichedBuilds,
      }),
    );
  });
}
