import type { Hono } from "hono";
import { decodeUtf8, type Evaluation } from "@unici/shared";
import { encodeAtprotoEventFrame } from "../../../crypto/cbor.ts";
import { listEvalBindings } from "../../../db/repository.ts";
import { splitLogChunkLines } from "../../../do/log-stream.ts";
import {
  parseGitHubActionsJobDrvPath,
  type HydratedGitHubActionsJob,
} from "../../github-actions-logs.ts";
import { extractWebSocketSubprotocolAuth } from "../auth.ts";
import { collectMultiParam, repoMatchesProject, type SpindleContext } from "../context.ts";
import { parseRepoIdentifier } from "../manifest.ts";
import {
  assignWorkflowsAndSteps,
  buildLogBackfillCborFrames,
  buildPipelineChannelKey,
  filterWorkflowBuilds,
  isTerminalEvaluationStatus,
  maxBackfillLines,
  spindleVirtualWorkflowName,
} from "../mapping.ts";
import {
  findEvaluationWithProject,
  listBuildAttemptsBatch,
  listBuildOutputsBatch,
  logChunkPageSize,
  maxTotalBackfillBytes,
  maxTotalBackfillChunks,
  readPipelineLogChunkPages,
  readWorkflowBuildsForEvaluation,
} from "../queries.ts";

const maxWorkflowFilters = 25;
const maxConcurrentJobHydrations = 4;

export function registerLogRoutes(app: Hono, ctx: SpindleContext): void {
  const { deps } = ctx;

  app.get("/xrpc/org.tangled.ci.subscribePipelineLogs", async (c) => {
    const repoParam = c.req.query("repo");
    const pipelineId = c.req.query("pipeline");
    if (!repoParam || !pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Query parameters 'repo' and 'pipeline' are required" },
        400,
      );
    }
    const parsedRepo = parseRepoIdentifier(repoParam);
    if (!parsedRepo) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
    }
    const rawCursor = c.req.query("cursor");
    let afterId = 0;
    if (rawCursor !== undefined) {
      const parsedCursor = Number(rawCursor);
      if (!Number.isInteger(parsedCursor) || parsedCursor < 0) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'cursor' parameter" }, 400);
      }
      afterId = parsedCursor;
    }

    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    if (!repoMatchesProject(parsedRepo, found.project)) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo ${repoParam}` }, 404);
    }

    const authorizationHeader = c.req.header("authorization");
    const subprotocolAuth = authorizationHeader
      ? null
      : extractWebSocketSubprotocolAuth(c.req.header("sec-websocket-protocol"));
    const access = await ctx.authorizePrivateProjectRead({
      project: found.project,
      authorizationHeader,
      subprotocolToken: subprotocolAuth?.token,
      lxm: "org.tangled.ci.subscribePipelineLogs",
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
    }
    // Verify subprotocol JWT on public repos too before echoing tangled.token
    if (found.project.visibility === "public" && subprotocolAuth) {
      const auth = await ctx.authenticate(
        undefined,
        "org.tangled.ci.subscribePipelineLogs",
        subprotocolAuth.token,
      );
      if (!auth.ok) {
        return c.json({ error: auth.error, message: auth.message }, auth.status);
      }
    }

    const upgrade = c.req.header("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return c.json({ error: "UpgradeRequired", message: "WebSocket upgrade required" }, 426, {
        upgrade: "websocket",
      });
    }
    if (!deps.logStreamUpgrade) {
      return c.json(
        { error: "NotImplemented", message: "WebSocket log stream upgrade is not configured" },
        501,
      );
    }

    const workflowFilters = collectMultiParam(c.req.query("workflows"), c.req.queries("workflows"));
    if (workflowFilters.length > maxWorkflowFilters) {
      return c.json(
        {
          error: "InvalidRequest",
          message: `Query 'workflows' supports at most ${maxWorkflowFilters} values`,
        },
        400,
      );
    }
    const workflowBuilds = await readWorkflowBuildsForEvaluation(
      deps.db,
      found.evaluation.id,
      true,
    );
    const plan = assignWorkflowsAndSteps(workflowBuilds);
    const matchedAssignments = filterWorkflowBuilds(plan, workflowFilters);
    const matchedBuildIds = matchedAssignments.map((entry) => entry.build.id);

    const [outputsByBuild, attemptsByBuild] = await Promise.all([
      listBuildOutputsBatch(deps.db, matchedBuildIds),
      listBuildAttemptsBatch(deps.db, matchedBuildIds),
    ]);
    for (const assignment of matchedAssignments) {
      const outputs = outputsByBuild.get(assignment.build.id);
      if (outputs) {
        assignment.build.outputs = outputs;
      }
      const attempts = attemptsByBuild.get(assignment.build.id);
      if (attempts) {
        assignment.build.attempts = attempts;
        const latestFailed = [...attempts]
          .toReversed()
          .find((entry) => entry.failureMessage !== null || entry.failureKind !== null);
        if (latestFailed) {
          assignment.build.error = latestFailed.failureMessage ?? latestFailed.failureKind;
        }
      }
    }

    const shouldQueryChunks = workflowFilters.length === 0 || matchedAssignments.length > 0;
    // Fetch log chunks in bounded pages so the 2 MiB budget stops D1 reads before materializing 500 large blobs
    const { chunks, lastCursor: pageAfterId } = shouldQueryChunks
      ? await readPipelineLogChunkPages(deps.db, {
          evaluationId: found.evaluation.id,
          afterId,
          workflowFilters,
          matchedBuildIds,
          maxChunks: maxTotalBackfillChunks,
          maxBytes: maxTotalBackfillBytes,
        })
      : { chunks: [], lastCursor: afterId };

    const hydratedGitHubJobs = new Map<string, HydratedGitHubActionsJob>();
    if (afterId === 0 && !plan.collapsed && deps.hydrateGitHubJob) {
      const chunkBuildIds = new Set(chunks.map((chunk) => chunk.buildId));
      const hydrationTargets = matchedAssignments
        .filter(
          (assignment) =>
            !chunkBuildIds.has(assignment.build.id) &&
            assignment.build.drvPath !== undefined &&
            parseGitHubActionsJobDrvPath(assignment.build.drvPath) !== null,
        )
        .slice(0, maxConcurrentJobHydrations);
      if (hydrationTargets.length > 0) {
        const bindings = await listEvalBindings(deps.db, found.evaluation.id);
        const results = await Promise.all(
          hydrationTargets.map(async (assignment) => {
            try {
              const hydrated = await deps.hydrateGitHubJob!({
                evaluationId: found.evaluation.id,
                project: found.project,
                bindings,
                build: assignment.build,
              });
              return hydrated ? ([assignment.build.id, hydrated] as const) : null;
            } catch (error) {
              deps.onCatchupError?.(error);
              return null;
            }
          }),
        );
        for (const result of results) {
          if (result) {
            hydratedGitHubJobs.set(result[0], result[1]);
          }
        }
      }
    }

    const isTerminal = isTerminalEvaluationStatus(found.evaluation.status);
    const backfillBinaryFrames = buildLogBackfillCborFrames({
      evaluationId: found.evaluation.id,
      evaluationStatus: found.evaluation.status,
      evalError: found.evaluation.evalError,
      startedAt: found.evaluation.startedAt,
      finishedAt: found.evaluation.finishedAt,
      plan,
      totalBuildCount: workflowBuilds.length,
      matchedAssignments,
      chunks,
      publicBaseUrl: deps.config.publicBaseUrl,
      isTerminal,
      hydratedGitHubJobs,
    });

    const readMissedChunks = async (cursorAfter: number): Promise<Uint8Array<ArrayBuffer>[]> => {
      if (!shouldQueryChunks) {
        return [];
      }
      const { chunks: missed } = await readPipelineLogChunkPages(deps.db, {
        evaluationId: found.evaluation.id,
        afterId: cursorAfter,
        workflowFilters,
        matchedBuildIds,
        maxChunks: logChunkPageSize,
        maxBytes: maxTotalBackfillBytes,
      });
      if (missed.length === 0) {
        return [];
      }
      const encoded: Uint8Array<ArrayBuffer>[] = [];
      let missedLinesEmitted = 0;
      for (const chunk of missed) {
        const assignment = plan.stepByBuildId.get(chunk.buildId);
        const workflow = assignment?.workflowId ?? spindleVirtualWorkflowName;
        let step = assignment?.step ?? 1;
        // Match backfill's per-attempt step numbering when replaying multi-attempt builds
        if (!plan.collapsed && assignment?.build.attempts && assignment.build.attempts.length > 1) {
          const sortedAttempts = [...assignment.build.attempts].toSorted(
            (a, b) => a.attemptNo - b.attemptNo,
          );
          const idx = chunk.attemptId
            ? sortedAttempts.findIndex((entry) => entry.id === chunk.attemptId)
            : -1;
          step = idx !== -1 ? idx + 1 : sortedAttempts.length;
        }
        const stream = chunk.stream === "stderr" ? "stderr" : "stdout";
        const time = new Date(chunk.createdAt).toISOString();
        for (const line of splitLogChunkLines(decodeUtf8(chunk.payload))) {
          if (missedLinesEmitted >= maxBackfillLines) {
            return encoded;
          }
          encoded.push(
            encodeAtprotoEventFrame(
              { op: 1, t: "#data" },
              {
                workflow,
                step,
                content: line,
                stream,
                time,
              },
            ),
          );
          missedLinesEmitted += 1;
        }
      }
      return encoded;
    };

    const isNowTerminal = async (): Promise<boolean> => {
      const row = await deps.db.first<{ status: Evaluation["status"] }>(
        "SELECT status FROM evaluations WHERE id = ?",
        [found.evaluation.id],
      );
      return row !== null && isTerminalEvaluationStatus(row.status);
    };

    return deps.logStreamUpgrade({
      request: c.req.raw,
      channelKey: buildPipelineChannelKey(found.evaluation.id),
      evaluationId: found.evaluation.id,
      backfillFrames: [],
      backfillBinaryFrames,
      lastBackfillCursor: pageAfterId,
      readMissedChunks,
      isNowTerminal,
      responseProtocol: subprotocolAuth?.responseProtocol,
      isTerminal,
    });
  });
}
