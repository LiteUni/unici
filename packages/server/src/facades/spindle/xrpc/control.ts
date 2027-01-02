import type { Hono } from "hono";
import {
  spindleApprovePipelineSchema,
  spindleCancelPipelineSchema,
  spindleNotifyEventSchema,
  spindleRetryPipelineSchema,
  type Evaluation,
} from "@unici/shared";
import { addEvalBinding, findOrCreateEvaluation } from "../../../db/repository.ts";
import { isCallerAuthorizedForRepo } from "../auth.ts";
import {
  parseJsonBody,
  readNestedString,
  readOptionalString,
  repoMatchesProject,
  type SpindleContext,
} from "../context.ts";
import { fetchKnotBranchHeadCommit, parseRepoIdentifier } from "../manifest.ts";
import {
  assignWorkflowsAndSteps,
  buildPipelineChannelKey,
  filterWorkflowBuilds,
  spindleTriggerManual,
  spindleTriggerPush,
} from "../mapping.ts";
import {
  cancelActivePipelineRecords,
  findEvaluationWithProject,
  loadActiveCancellationTargets,
  readWorkflowBuildsForEvaluation,
} from "../queries.ts";

export function registerControlRoutes(app: Hono, ctx: SpindleContext): void {
  const { deps } = ctx;

  app.post("/xrpc/org.tangled.event.notifyEvent", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.event.notifyEvent",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleNotifyEventSchema, {
      tangledKeys: ["event"],
      legacyKeys: ["kind", "did"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;

    if ("event" in payload) {
      if (!parseRepoIdentifier(payload.repo)) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
      }
      const repo = await ctx.resolveRepoByParam(payload.repo);
      if (!repo) {
        return c.json(
          { error: "RepoNotFound", message: "Repository is not indexed on this spindle" },
          404,
        );
      }
      const eventObj = payload.event as Record<string, unknown>;
      const eventType = payload.event.$type;
      let commitSha: string | undefined;
      let gitRef: string | null = readOptionalString(eventObj, "ref") ?? null;
      let pullRkey: string | null = null;
      let trustTier: Evaluation["trustTier"] = "trusted_only";
      let externalRef: string;

      if (eventType === spindleTriggerManual) {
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
        commitSha =
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head");
        if (!commitSha && repo.knot) {
          commitSha =
            (await fetchKnotBranchHeadCommit({
              knot: repo.knot,
              repoDid: repo.repoDid,
              preferredBranch: gitRef ?? repo.defaultBranch,
              fetchImpl: deps.fetchImpl,
            })) ?? undefined;
        }
        commitSha = commitSha ?? gitRef ?? repo.defaultBranch;
        externalRef = `manual:${auth.did}`;
      } else if (eventType === spindleTriggerPush) {
        if (!repo.knotDid || auth.did !== repo.knotDid) {
          return c.json(
            {
              error: "Forbidden",
              message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
            },
            403,
          );
        }
        commitSha =
          readOptionalString(eventObj, "newSha") ??
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head") ??
          readOptionalString(eventObj, "rkey");
        externalRef = `push:${readOptionalString(eventObj, "rkey") ?? commitSha ?? "head"}`;
      } else {
        if (!repo.knotDid || auth.did !== repo.knotDid) {
          return c.json(
            {
              error: "Forbidden",
              message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
            },
            403,
          );
        }
        trustTier = "ephemeral_sandboxed";
        commitSha =
          readNestedString(eventObj, "source", "sha") ??
          readOptionalString(eventObj, "commit") ??
          readOptionalString(eventObj, "rev") ??
          readOptionalString(eventObj, "sha") ??
          readOptionalString(eventObj, "head") ??
          readOptionalString(eventObj, "rkey");
        gitRef = gitRef ?? readNestedString(eventObj, "target", "branch") ?? null;
        pullRkey =
          readOptionalString(eventObj, "pullRkey") ?? readOptionalString(eventObj, "rkey") ?? null;
        externalRef = `pull_request:${pullRkey ?? commitSha ?? "pr"}`;
      }
      if (!commitSha) {
        return c.json(
          { error: "InvalidRequest", message: "Event must include a commit identifier" },
          400,
        );
      }

      const { project, jobsetId } = await ctx.ensureProjectAndJobset(
        repo,
        pullRkey ? `pull-${pullRkey}` : "default",
        gitRef,
      );
      const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
        projectId: project.id,
        jobsetId,
        commitSha,
        gitRef,
        trustTier,
      });
      await addEvalBinding(deps.db, {
        evaluationId: evaluation.id,
        platform: "tangled",
        repoDid: repo.repoDid,
        repoName: repo.name,
        pipelineId: evaluation.id,
        pullRkey,
        externalRef,
      });
      await deps.onPipelineRequested?.({
        evaluation,
        created,
        project,
        event: payload,
        repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
        callerDid: auth.did,
      });
      return c.json({
        ci: { pipelines: [evaluation.id] },
        evaluationId: evaluation.id,
        pipelineId: evaluation.id,
        created,
        deduplicated: !created,
        status: evaluation.status,
      });
    }

    const repoDid = payload.repo?.did ?? payload.did;
    const repoName = payload.repo?.name;
    if (!repoName) {
      return c.json({ error: "InvalidRequest", message: "Event must include repo.name" }, 400);
    }
    const repo = await ctx.resolveQualifiedRepo(repoDid, repoName);
    if (!repo) {
      return c.json(
        { error: "RepoNotFound", message: `Repository ${repoDid}/${repoName} is not registered` },
        404,
      );
    }

    if (payload.kind === "manual" || payload.kind === "workflow_dispatch") {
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
    } else if (!repo.knotDid || auth.did !== repo.knotDid) {
      return c.json(
        {
          error: "Forbidden",
          message: `Event issuer ${auth.did} does not match configured knot DID ${repo.knotDid ?? "<none>"}`,
        },
        403,
      );
    }

    const commitSha = payload.rev ?? payload.rkey;
    if (!commitSha) {
      return c.json(
        {
          error: "InvalidRequest",
          message: "Event must include rev or rkey to identify the commit",
        },
        400,
      );
    }
    const { project, jobsetId } = await ctx.ensureProjectAndJobset(
      repo,
      payload.pullRkey ? `pull-${payload.pullRkey}` : "default",
      payload.ref ?? null,
    );
    const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
      projectId: project.id,
      jobsetId,
      commitSha,
      gitRef: payload.ref ?? null,
      trustTier:
        payload.kind === "pull_request" || payload.pullRkey
          ? "ephemeral_sandboxed"
          : "trusted_only",
    });
    const externalRef =
      payload.kind === "manual" || payload.kind === "workflow_dispatch"
        ? `manual:${auth.did}`
        : `${payload.kind}:${payload.rkey ?? commitSha}`;
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: evaluation.id,
      pullRkey: payload.pullRkey ?? null,
      externalRef,
    });
    await deps.onPipelineRequested?.({
      evaluation,
      created,
      project,
      event: payload,
      repo: { did: repo.repoDid, name: repo.name, knot: repo.knot },
      callerDid: auth.did,
    });
    return c.json({
      ci: { pipelines: [evaluation.id] },
      evaluationId: evaluation.id,
      pipelineId: evaluation.id,
      created,
      deduplicated: !created,
      status: evaluation.status,
    });
  });

  app.post("/xrpc/org.tangled.ci.retryPipeline", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.retryPipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleRetryPipelineSchema, {
      tangledKeys: ["repo", "pipeline", "workflows"],
      legacyKeys: ["pipelineId", "jobId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await ctx.resolveRepoForProject(found.project);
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
        { error: "Forbidden", message: "Caller is not authorized to retry this pipeline" },
        403,
      );
    }
    const jobId = "pipeline" in payload ? undefined : payload.jobId;
    const workflows = "pipeline" in payload ? payload.workflows : undefined;
    if (workflows && workflows.length > 0) {
      const workflowBuilds = await readWorkflowBuildsForEvaluation(deps.db, found.evaluation.id);
      const matched = filterWorkflowBuilds(assignWorkflowsAndSteps(workflowBuilds), workflows);
      if (matched.length === 0) {
        return c.json(
          { error: "NotFound", message: "No matching workflows found in pipeline" },
          404,
        );
      }
    }
    const retried = deps.onRetry
      ? await deps.onRetry({
          originalEvaluation: found.evaluation,
          project: found.project,
          jobId,
          workflows,
          callerDid: auth.did,
        })
      : await findOrCreateEvaluation(deps.db, {
          projectId: found.project.id,
          jobsetId: found.evaluation.jobsetId,
          commitSha: found.evaluation.commitSha,
          gitRef: found.evaluation.gitRef,
          flakeRef: found.evaluation.flakeRef,
          trustTier: found.evaluation.trustTier,
          retry: true,
        });
    await addEvalBinding(deps.db, {
      evaluationId: retried.evaluation.id,
      platform: "tangled",
      repoDid: repo.repoDid,
      repoName: repo.name,
      pipelineId: retried.evaluation.id,
      externalRef: `retry:${found.evaluation.id}`,
    });
    return c.json({
      pipeline: retried.evaluation.id,
      created: retried.created,
    });
  });

  app.post("/xrpc/org.tangled.ci.cancelPipeline", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.cancelPipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleCancelPipelineSchema, {
      tangledKeys: ["repo", "pipeline"],
      legacyKeys: ["pipelineId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await ctx.resolveRepoForProject(found.project);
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
        { error: "Forbidden", message: "Caller is not authorized to cancel this pipeline" },
        403,
      );
    }

    const now = Date.now();
    const { cancelledBuildIds, activeAttempts } = await loadActiveCancellationTargets(
      deps.db,
      found.evaluation.id,
    );
    await cancelActivePipelineRecords(deps.db, found.evaluation.id, now);
    await deps.onCancel?.({
      evaluation: found.evaluation,
      project: found.project,
      cancelledBuildIds,
      activeAttempts,
      reason: body.data.reason,
      callerDid: auth.did,
    });
    await deps.logStreamHub?.closeChannel(
      buildPipelineChannelKey(found.evaluation.id),
      body.data.reason ?? "cancelled",
    );
    return c.json({
      ok: true,
      pipelineId: found.evaluation.id,
      cancelledBuilds: cancelledBuildIds.length,
    });
  });

  app.post("/xrpc/org.tangled.ci.approvePipeline", async (c) => {
    const auth = await ctx.authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.approvePipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleApprovePipelineSchema, {
      tangledKeys: ["repo", "pipeline"],
      legacyKeys: ["pipelineId"],
    });
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const payload = body.data;
    const pipelineId = "pipeline" in payload ? payload.pipeline : payload.pipelineId;
    const approved = "pipeline" in payload ? (payload.approved ?? true) : payload.approved;
    const parsedRepo = "pipeline" in payload ? parseRepoIdentifier(payload.repo) : null;
    if ("pipeline" in payload && !parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' identifier" }, 400);
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (parsedRepo && !repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo` }, 404);
    }
    const repo = await ctx.resolveRepoForProject(found.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
      ownerOnly: true,
    });
    if (!allowed) {
      return c.json(
        { error: "Forbidden", message: "Only repository owner or admin may approve pipelines" },
        403,
      );
    }
    if (!approved) {
      const { cancelledBuildIds, activeAttempts } = await loadActiveCancellationTargets(
        deps.db,
        found.evaluation.id,
      );
      await cancelActivePipelineRecords(deps.db, found.evaluation.id, Date.now());
      await deps.onCancel?.({
        evaluation: found.evaluation,
        project: found.project,
        cancelledBuildIds,
        activeAttempts,
        reason: body.data.comment ?? "rejected",
        callerDid: auth.did,
      });
      await deps.logStreamHub?.closeChannel(
        buildPipelineChannelKey(found.evaluation.id),
        body.data.comment ?? "rejected",
      );
    }
    // Leave trust_tier unchanged so approved fork PRs stay sandboxed unless explicitly promoted by caller
    await deps.onApprove?.({
      evaluation: found.evaluation,
      project: found.project,
      approved,
      comment: body.data.comment,
      callerDid: auth.did,
    });
    return c.json({
      ok: true,
      pipelineId: found.evaluation.id,
      approved,
    });
  });
}
