import type { Hono } from "hono";
import * as v from "valibot";
import {
  attemptCompleteRequestSchema,
  attemptEventsRequestSchema,
  classifyNixFailure,
  ingestEventItemSchema,
  ingestPlanOutputSchema,
  type BuildStatus,
  type FailureKind,
} from "@unici/shared";
import {
  getBuildById,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  onBuildTerminal,
  recordAttemptHeartbeat,
} from "../../db/repository.ts";
import { assignWorkflowsAndSteps } from "../../facades/spindle/mapping.ts";
import { upsertBuildOutputsBatch, verifyAttemptRequest } from "./attempt-routes.ts";
import {
  LogQuotaExceededError,
  getEvaluationById,
  maxAttemptCompleteBodyBytes,
  maxEventsBodyBytes,
  terminalStatusSet,
  type GithubIngestDeps,
  type LogQuotaTracker,
  type ProjectSlugRow,
} from "./auth.ts";
import { finalizeBuildOrFallback } from "./event-routes.ts";
import { emitLogChunks, lookupLightBuildStep, resolveAttemptStep } from "./log-attribution.ts";
import { reconcileEvaluationStatusFromBuilds } from "./plan-routes.ts";
import { isTerminalEvaluationStatus } from "../../facades/spindle/mapping.ts";

const extendedAttemptCompleteSchema = v.object({
  ...attemptCompleteRequestSchema.entries,
  memoryMbUsed: v.optional(v.number()),
  diskGbUsed: v.optional(v.number()),
  durationSec: v.optional(v.number()),
  unfinishedDrvPaths: v.optional(v.array(v.string())),
});

const extendedAttemptEventItemSchema = v.object({
  ...ingestEventItemSchema.entries,
  outputs: v.optional(v.array(ingestPlanOutputSchema)),
});

const extendedAttemptEventsRequestSchema = v.object({
  ...attemptEventsRequestSchema.entries,
  events: v.pipe(v.array(extendedAttemptEventItemSchema), v.maxLength(100)),
});

export function registerAttemptReportingRoutes(app: Hono, deps: GithubIngestDeps): void {
  app.post("/api/v1/attempts/events", async (c) => {
    const verified = await verifyAttemptRequest(
      deps,
      c.req.raw,
      maxEventsBodyBytes,
      extendedAttemptEventsRequestSchema,
      "invalid attempt events payload",
    );
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status);
    }
    const { data: body, attemptRow } = verified;
    if (attemptRow.status !== "dispatched" && attemptRow.status !== "running") {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const attemptBuild = await getBuildById(deps.db, attemptRow.build_id);
    if (!attemptBuild) {
      return c.json({ error: "build not found" }, 404);
    }
    if (attemptBuild.currentAttemptId !== attemptRow.id) {
      return c.json({ error: "attempt is no longer active for this build" }, 409);
    }
    const evaluation = await getEvaluationById(deps.db, attemptBuild.evaluationId);
    if (!evaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }

    const existingBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const buildById = new Map(existingBuilds.map((b) => [b.id, b]));
    const buildByDrv = new Map(existingBuilds.map((b) => [b.drvPath, b]));
    const workflowPlan = assignWorkflowsAndSteps(existingBuilds);
    for (const event of body.events) {
      const targetBuild = event.buildId
        ? buildById.get(event.buildId)
        : event.drvPath
          ? buildByDrv.get(event.drvPath)
          : attemptBuild;
      if (
        targetBuild &&
        targetBuild.currentAttemptId !== null &&
        targetBuild.currentAttemptId !== attemptRow.id
      ) {
        return c.json({ error: "event does not match current active attempt" }, 403);
      }
    }

    await recordAttemptHeartbeat(deps.db, { attemptId: attemptRow.id, timestamp: Date.now() });
    let appendedChunks = 0;
    let updatedBuilds = 0;
    const changedBuildIds = new Set<string>();
    const unblockedBuildIds = new Set<string>();
    const dependencyFailedBuildIds = new Set<string>();
    const quota: LogQuotaTracker = { evalBytes: null, buildBytes: new Map<string, number>() };
    const pendingTerminal: Array<{
      buildId: string;
      status: BuildStatus;
      finishedAt: number;
    }> = [];

    try {
      for (const event of body.events) {
        const timestamp = event.timestamp ?? Date.now();
        const targetBuild = event.buildId
          ? buildById.get(event.buildId)
          : event.drvPath
            ? buildByDrv.get(event.drvPath)
            : attemptBuild;
        if (!targetBuild) {
          if (event.chunk && event.chunk.length > 0 && deps.onLogFrame) {
            await deps.onLogFrame(evaluation.id, {
              type: "data",
              cursor: 0,
              stream: event.stream,
              chunk: event.chunk,
              timestamp,
            });
          }
          continue;
        }
        if (event.chunk && event.chunk.length > 0) {
          const targetStep = resolveAttemptStep(
            workflowPlan,
            targetBuild.id,
            attemptRow.attempt_no,
          );
          await emitLogChunks({
            deps,
            buildId: targetBuild.id,
            evaluationId: evaluation.id,
            attemptId: attemptRow.id,
            stream: event.stream,
            chunk: event.chunk,
            timestamp,
            workflow: targetStep.workflow ?? targetBuild.attrPath.replaceAll("/", ":"),
            step: targetStep.step,
            quota,
          });
          appendedChunks += 1;
        }
        if (event.outputs && event.outputs.length > 0) {
          await upsertBuildOutputsBatch(deps.db, targetBuild.id, event.outputs);
        }
        if (event.status) {
          if (terminalStatusSet.has(event.status)) {
            pendingTerminal.push({
              buildId: targetBuild.id,
              status: event.status,
              finishedAt: timestamp,
            });
            changedBuildIds.add(targetBuild.id);
          } else {
            await deps.db.run("UPDATE builds SET status = ?, updated_at = ? WHERE id = ?", [
              event.status,
              timestamp,
              targetBuild.id,
            ]);
            changedBuildIds.add(targetBuild.id);
          }
          updatedBuilds += 1;
        }
      }

      if (pendingTerminal.length > 0) {
        const lastTerminal = pendingTerminal[pendingTerminal.length - 1]!;
        if (pendingTerminal.length > 1) {
          await deps.db.batch(
            pendingTerminal.slice(0, -1).map((entry) => ({
              sql: `UPDATE builds
                    SET status = ?, updated_at = ?, finished_at = ?
                    WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
              params: [entry.status, entry.finishedAt, entry.finishedAt, entry.buildId],
            })),
          );
        }
        const dag = await onBuildTerminal(deps.db, {
          buildId: lastTerminal.buildId,
          status: lastTerminal.status,
          finishedAt: lastTerminal.finishedAt,
        });
        for (const id of dag.unblockedBuildIds) {
          unblockedBuildIds.add(id);
          changedBuildIds.add(id);
        }
        for (const id of dag.dependencyFailedBuildIds) {
          dependencyFailedBuildIds.add(id);
          changedBuildIds.add(id);
        }
        for (let i = 0; i < pendingTerminal.length; i += 1) {
          const entry = pendingTerminal[i]!;
          await deps.onBuildTerminal?.({
            buildId: entry.buildId,
            status: entry.status,
            ...(i === pendingTerminal.length - 1
              ? dag
              : { unblockedBuildIds: [], dependencyFailedBuildIds: [] }),
          });
        }
      }
    } catch (error) {
      if (error instanceof LogQuotaExceededError) {
        return c.json({ error: error.message }, 413);
      }
      throw error;
    }

    if (changedBuildIds.size > 0 && deps.onEvaluationUpdated) {
      const refreshedBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
      await deps.onEvaluationUpdated({
        evaluation,
        builds: refreshedBuilds,
        changedBuildIds: [...changedBuildIds],
      });
    }

    return c.json({
      ok: true,
      appendedChunks,
      updatedBuilds,
      unblockedBuildIds: [...unblockedBuildIds],
      dependencyFailedBuildIds: [...dependencyFailedBuildIds],
    });
  });

  app.post("/api/v1/attempts/complete", async (c) => {
    const verified = await verifyAttemptRequest(
      deps,
      c.req.raw,
      maxAttemptCompleteBodyBytes,
      extendedAttemptCompleteSchema,
      "invalid complete payload",
    );
    if (!verified.ok) {
      return c.json({ error: verified.error }, verified.status);
    }
    const { data: body, attemptRow } = verified;
    const isActiveAttempt = attemptRow.status === "dispatched" || attemptRow.status === "running";
    const isMatchingNonFallbackRetry =
      !isActiveAttempt && attemptRow.status === body.status && body.status !== "infra_error";
    if (!isActiveAttempt && !isMatchingNonFallbackRetry) {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const build = await getBuildById(deps.db, attemptRow.build_id);
    if (!build) {
      return c.json({ error: "build not found" }, 404);
    }
    // Resume only when a prior completion flipped the attempt row but crashed before finalizing the build
    if (isMatchingNonFallbackRetry && terminalStatusSet.has(build.status)) {
      return c.json({ error: `attempt is already ${attemptRow.status}` }, 409);
    }
    const evaluation = await getEvaluationById(deps.db, build.evaluationId);
    if (!evaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const project = await deps.db.first<ProjectSlugRow>(
      "SELECT id, slug, repo_url, default_branch, enabled FROM projects WHERE id = ?",
      [build.projectId],
    );
    if (!project) {
      return c.json({ error: "project not found" }, 404);
    }

    const finishedAt = body.finishedAt ?? Date.now();
    if (isActiveAttempt && body.logChunk && body.logChunk.length > 0) {
      try {
        const targetStep = await lookupLightBuildStep(
          deps.db,
          evaluation.id,
          build.id,
          attemptRow.attempt_no,
        );
        await emitLogChunks({
          deps,
          buildId: build.id,
          evaluationId: evaluation.id,
          attemptId: attemptRow.id,
          stream: body.status === "succeeded" ? "stdout" : "stderr",
          chunk: body.logChunk,
          timestamp: finishedAt,
          workflow: targetStep?.workflow,
          step: targetStep?.step,
        });
      } catch (error) {
        if (error instanceof LogQuotaExceededError) {
          return c.json({ error: error.message }, 413);
        }
        throw error;
      }
    }

    const failureKind: FailureKind | null =
      body.status === "succeeded" || body.status === "cancelled"
        ? null
        : (body.failureKind ??
          classifyNixFailure(body.logChunk ?? body.failureMessage ?? "", body.exitCode) ??
          (body.status === "build_error" ? "drv_failed" : "dispatch_error"));

    // Persist idempotent outputs before flipping the attempt row so a failed write remains retryable
    if (body.status === "succeeded" && body.outputs && body.outputs.length > 0) {
      await upsertBuildOutputsBatch(deps.db, build.id, body.outputs);
    }

    if (isActiveAttempt) {
      // Atomic transition prevents concurrent completions from dispatching duplicate fallbacks
      const claimTransition = await deps.db.run(
        `UPDATE attempts
         SET status = ?, failure_kind = ?, failure_message = ?, exit_code = ?, finished_at = ?
         WHERE id = ? AND status IN ('dispatched', 'running')`,
        [
          body.status,
          failureKind,
          body.failureMessage ?? null,
          body.exitCode ?? null,
          finishedAt,
          attemptRow.id,
        ],
      );
      if (claimTransition.changes === 0) {
        return c.json({ error: "attempt is already completed" }, 409);
      }
    }
    const attemptsAfterUpdate = await listAttemptsForBuild(deps.db, build.id);
    const attempt = attemptsAfterUpdate.find((entry) => entry.id === attemptRow.id) ?? null;

    let buildStatus: BuildStatus;
    let dispatchedFallback = false;
    let fallbackAttemptId: string | null = null;
    let fallbackProviderId: string | null = null;
    let unblockedBuildIds: string[] = [];
    let dependencyFailedBuildIds: string[] = [];

    if (body.status === "succeeded") {
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "succeeded",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "succeeded";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else if (body.status === "cancelled") {
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "cancelled",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "cancelled";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else if (body.status === "build_error" || failureKind === "drv_failed") {
      const dag = await onBuildTerminal(deps.db, {
        buildId: build.id,
        status: "failed_build",
        finishedAt,
      });
      unblockedBuildIds = dag.unblockedBuildIds;
      dependencyFailedBuildIds = dag.dependencyFailedBuildIds;
      buildStatus = "failed_build";
      await deps.onBuildTerminal?.({ buildId: build.id, status: buildStatus, ...dag });
    } else {
      const finalized = await finalizeBuildOrFallback({
        deps,
        build,
        evaluation,
        projectSlug: project.slug,
        failureKind: failureKind ?? "dispatch_error",
        observedMemoryMb: body.memoryMbUsed,
        observedDiskGb: body.diskGbUsed,
        observedDurationSec: body.durationSec,
        finishedAt,
      });
      buildStatus = finalized.buildStatus;
      dispatchedFallback = finalized.dispatchedFallback;
      fallbackAttemptId = finalized.fallbackAttemptId;
      fallbackProviderId = finalized.fallbackProviderId;
      unblockedBuildIds = finalized.unblockedBuildIds;
      dependencyFailedBuildIds = finalized.dependencyFailedBuildIds;

      // Retry or abort unfinished synthetic-fallback siblings so they are never stranded queued/running
      if (body.unfinishedDrvPaths && body.unfinishedDrvPaths.length > 0) {
        const evalBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
        const siblingSet = new Set(body.unfinishedDrvPaths);
        const siblings = evalBuilds.filter(
          (sibling) =>
            sibling.id !== build.id &&
            siblingSet.has(sibling.drvPath) &&
            sibling.currentAttemptId === null &&
            !terminalStatusSet.has(sibling.status),
        );
        if (dispatchedFallback) {
          for (const sibling of siblings) {
            await finalizeBuildOrFallback({
              deps,
              build: sibling,
              evaluation,
              projectSlug: project.slug,
              failureKind: failureKind ?? "dispatch_error",
              finishedAt,
            });
          }
        } else if (siblings.length > 0) {
          // Batch abort updates and propagate DAG transitions once to avoid O(n^2) evaluation scans
          const lastSibling = siblings[siblings.length - 1]!;
          if (siblings.length > 1) {
            const abortStatements = siblings.slice(0, -1).map((sibling) => ({
              sql: `UPDATE builds
                    SET status = 'aborted_infra', updated_at = ?, finished_at = ?
                    WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
              params: [finishedAt, finishedAt, sibling.id],
            }));
            for (let offset = 0; offset < abortStatements.length; offset += 200) {
              await deps.db.batch(abortStatements.slice(offset, offset + 200));
            }
          }
          const siblingDag = await onBuildTerminal(deps.db, {
            buildId: lastSibling.id,
            status: "aborted_infra",
            finishedAt,
          });
          for (let i = 0; i < siblings.length; i += 1) {
            await deps.onBuildTerminal?.({
              buildId: siblings[i]!.id,
              status: "aborted_infra",
              ...(i === siblings.length - 1
                ? siblingDag
                : { unblockedBuildIds: [], dependencyFailedBuildIds: [] }),
            });
          }
          unblockedBuildIds.push(...siblingDag.unblockedBuildIds);
          dependencyFailedBuildIds.push(...siblingDag.dependencyFailedBuildIds);
        }
      }
    }

    await reconcileEvaluationStatusFromBuilds({
      db: deps.db,
      evaluationId: evaluation.id,
      fallbackStatus: "succeeded",
      finishedAt,
    });
    const [builds, updatedEval] = await Promise.all([
      listBuildsForEvaluation(deps.db, evaluation.id),
      getEvaluationById(deps.db, evaluation.id),
    ]);
    const effectiveEval = updatedEval ?? evaluation;
    const isEvalTerminal = isTerminalEvaluationStatus(effectiveEval.status);
    if (isEvalTerminal && deps.onLogFrame) {
      const terminalStep = resolveAttemptStep(
        assignWorkflowsAndSteps(builds),
        build.id,
        attemptRow.attempt_no,
      );
      // Emit eof only once the evaluation finishes so Attempt #1 -> #2 log streams stay stitched
      await deps.onLogFrame(evaluation.id, {
        type: "control",
        state: "eof",
        outcome: effectiveEval.status === "succeeded" ? "success" : "failed",
        ...(terminalStep.workflow !== undefined && terminalStep.step !== undefined
          ? {
              workflow: terminalStep.workflow,
              step: terminalStep.step,
              kind: "user",
              message: `Attempt #${attemptRow.attempt_no} · ${attempt?.providerId ?? "runner"}`,
            }
          : {}),
      });
    }
    await deps.onEvaluationUpdated?.({
      evaluation: effectiveEval,
      builds,
      changedBuildIds: [build.id, ...unblockedBuildIds, ...dependencyFailedBuildIds],
    });

    return c.json({
      attempt,
      buildStatus,
      failureKind,
      dispatchedFallback,
      fallbackAttemptId,
      fallbackProviderId,
      unblockedBuildIds,
      dependencyFailedBuildIds,
    });
  });
}
