import type { Hono } from "hono";
import * as v from "valibot";
import {
  classifyNixFailure,
  failureKindSchema,
  ingestCompleteRequestSchema,
  ingestEventsRequestSchema,
  readBoundedJsonBody,
  type Build,
  type BuildStatus,
  type Evaluation,
  type FailureKind,
} from "@unici/shared";
import {
  completeAttempt,
  getBuildById,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  listBuildsForEvaluationSummary,
  onBuildTerminal,
  recordAttemptHeartbeat,
} from "../../db/repository.ts";
import {
  assignWorkflowsAndSteps,
  isTerminalEvaluationStatus,
} from "../../facades/spindle/mapping.ts";
import {
  dispatchFallback,
  escalateFailureResources,
  retryableFailureKinds,
} from "../../scheduler/router.ts";
import {
  LogQuotaExceededError,
  authorizeGithubOidc,
  defaultMaxAttempts,
  getEvaluationById,
  getEvaluationWithOidc,
  maxCompleteBodyBytes,
  maxEventsBodyBytes,
  oidcBindingMatches,
  resolveValidAttemptId,
  terminalStatusSet,
  type AttemptLookupRow,
  type GithubIngestDeps,
  type LogQuotaTracker,
} from "./auth.ts";
import {
  attributeChunkToBuilds,
  emitAttributedLogChunksBatch,
  emitLogChunks,
} from "./log-attribution.ts";
import { reconcileEvaluationStatusFromBuilds } from "./plan-routes.ts";

const extendedIngestCompleteSchema = v.object({
  ...ingestCompleteRequestSchema.entries,
  buildId: v.optional(v.string()),
  attemptId: v.optional(v.string()),
  failureKind: v.optional(v.nullable(failureKindSchema)),
  failureMessage: v.optional(v.nullable(v.string())),
  exitCode: v.optional(v.nullable(v.number())),
  logTail: v.optional(v.string()),
});

export async function finalizeBuildOrFallback(params: {
  deps: GithubIngestDeps;
  build: Build;
  evaluation: Evaluation;
  projectSlug: string;
  failureKind: FailureKind;
  observedMemoryMb?: number | null;
  observedDiskGb?: number | null;
  observedDurationSec?: number | null;
  finishedAt: number;
}): Promise<{
  buildStatus: BuildStatus;
  dispatchedFallback: boolean;
  fallbackAttemptId: string | null;
  fallbackProviderId: string | null;
  unblockedBuildIds: string[];
  dependencyFailedBuildIds: string[];
}> {
  const { deps, build, evaluation, failureKind } = params;
  // Never retry derivation build errors
  if (failureKind === "drv_failed" || !retryableFailureKinds.has(failureKind)) {
    const dag = await onBuildTerminal(deps.db, {
      buildId: build.id,
      status: "failed_build",
      finishedAt: params.finishedAt,
    });
    await deps.onBuildTerminal?.({
      buildId: build.id,
      status: "failed_build",
      ...dag,
    });
    return {
      buildStatus: "failed_build",
      dispatchedFallback: false,
      fallbackAttemptId: null,
      fallbackProviderId: null,
      ...dag,
    };
  }

  const attempts = await listAttemptsForBuild(deps.db, build.id);
  // Exclude only pre-dispatch failures that were never accepted or started by a provider
  const executedAttempts = attempts.filter(
    (attempt) =>
      !(
        attempt.failureKind === "dispatch_error" &&
        attempt.externalRunId === null &&
        attempt.lastHeartbeatAt === null
      ),
  );
  const failedProviderIds = [
    ...new Set(
      executedAttempts
        .filter((attempt) => attempt.status === "infra_error" || attempt.status === "build_error")
        .map((attempt) => attempt.providerId)
        .filter((providerId): providerId is string => providerId !== null),
    ),
  ];
  const maxAttempts = deps.maxAttempts ?? defaultMaxAttempts;
  const remainingAttempts = maxAttempts - executedAttempts.length;
  const providers = deps.providers ?? [];
  const claimSecret = deps.config.claimSecret;

  if (build.trustTier === "trusted_only") {
    await escalateFailureResources(deps.db, {
      projectId: build.projectId,
      attrPath: build.attrPath,
      system: build.system,
      failureKind,
      observedMemoryMb: params.observedMemoryMb,
      observedDiskGb: params.observedDiskGb,
      observedDurationSec: params.observedDurationSec,
    });
  }

  if (remainingAttempts > 0 && providers.length > 0 && claimSecret) {
    const dispatcher = deps.dispatchFallbackFn ?? dispatchFallback;
    const result = await dispatcher({
      db: deps.db,
      providers,
      claimSecret,
      serverUrl: deps.config.publicBaseUrl,
      buildId: build.id,
      evaluationId: evaluation.id,
      projectId: build.projectId,
      projectSlug: params.projectSlug,
      attrPath: build.attrPath,
      system: build.system,
      drvPath: build.drvPath,
      gitRef: evaluation.gitRef,
      commitSha: evaluation.commitSha,
      trustTier: build.trustTier,
      maxDispatchAttempts: remainingAttempts,
      failedProviderIds,
    });
    if (result.dispatched) {
      return {
        buildStatus: "running",
        dispatchedFallback: true,
        fallbackAttemptId: result.attempt.id,
        fallbackProviderId: result.providerId,
        unblockedBuildIds: [],
        dependencyFailedBuildIds: [],
      };
    }
  }

  const dag = await onBuildTerminal(deps.db, {
    buildId: build.id,
    status: "aborted_infra",
    finishedAt: params.finishedAt,
  });
  await deps.onBuildTerminal?.({
    buildId: build.id,
    status: "aborted_infra",
    ...dag,
  });
  return {
    buildStatus: "aborted_infra",
    dispatchedFallback: false,
    fallbackAttemptId: null,
    fallbackProviderId: null,
    ...dag,
  };
}

export function registerEventRoutes(app: Hono, deps: GithubIngestDeps): void {
  app.post("/api/v1/ingest/events", async (c) => {
    const auth = await authorizeGithubOidc(deps, c.req.header("authorization"));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxEventsBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(ingestEventsRequestSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid events payload" }, 400);
    }
    const foundEvaluation = await getEvaluationWithOidc(deps.db, parsed.output.evaluationId);
    if (!foundEvaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const { evaluation, oidcBinding } = foundEvaluation;
    if (evaluation.projectId !== auth.project.id) {
      return c.json({ error: "evaluation does not belong to authenticated repository" }, 403);
    }
    if (!oidcBindingMatches(oidcBinding, auth.oidcBinding)) {
      return c.json({ error: "evaluation is not bound to authenticated OIDC workflow run" }, 403);
    }

    const existingBuilds = await listBuildsForEvaluationSummary(deps.db, evaluation.id);
    const buildById = new Map(existingBuilds.map((b) => [b.id, b]));
    const buildByDrv = new Map(existingBuilds.map((b) => [b.drvPath, b]));
    const workflowPlan = assignWorkflowsAndSteps(existingBuilds);
    const validAttemptCache = new Map<string, string | null>();
    const lookupValidAttemptId = async (
      attemptId: string | undefined,
      buildId: string,
    ): Promise<string | null> => {
      if (!attemptId) {
        return null;
      }
      const cacheKey = `${attemptId}\0${buildId}`;
      if (validAttemptCache.has(cacheKey)) {
        return validAttemptCache.get(cacheKey) ?? null;
      }
      const resolved = await resolveValidAttemptId(deps.db, attemptId, buildId);
      validAttemptCache.set(cacheKey, resolved);
      return resolved;
    };
    // Validate attempt ownership across the whole batch before mutating any rows
    for (const event of parsed.output.events) {
      if (!event.status) {
        continue;
      }
      const targetBuild = event.buildId
        ? buildById.get(event.buildId)
        : event.drvPath
          ? buildByDrv.get(event.drvPath)
          : undefined;
      if (!targetBuild || targetBuild.currentAttemptId === null) {
        continue;
      }
      const validAttemptId = await lookupValidAttemptId(event.attemptId, targetBuild.id);
      if (validAttemptId !== targetBuild.currentAttemptId) {
        return c.json({ error: "status event does not match current active attempt" }, 403);
      }
    }
    let appendedChunks = 0;
    let updatedBuilds = 0;
    let evalEventsRecorded = 0;
    const unblockedBuildIds = new Set<string>();
    const dependencyFailedBuildIds = new Set<string>();
    const quota: LogQuotaTracker = { evalBytes: null, buildBytes: new Map<string, number>() };
    const pendingTerminal: Array<{
      buildId: string;
      status: BuildStatus;
      finishedAt: number;
      validAttemptId: string | null;
      failureKind: FailureKind | null;
      failureMessage: string | null;
      exitCode: number | null;
    }> = [];

    try {
      for (const event of parsed.output.events) {
        const timestamp = event.timestamp ?? Date.now();
        const targetBuild = event.buildId
          ? buildById.get(event.buildId)
          : event.drvPath
            ? buildByDrv.get(event.drvPath)
            : undefined;
        if (!targetBuild) {
          if (event.failureKind || event.failureMessage) {
            await deps.db.run(
              "UPDATE evaluations SET eval_error = COALESCE(?, eval_error) WHERE id = ?",
              [event.failureMessage ?? event.failureKind ?? null, evaluation.id],
            );
            evalEventsRecorded += 1;
          }
          if (event.chunk && event.chunk.length > 0) {
            if (existingBuilds.length > 0) {
              const attributed = attributeChunkToBuilds({
                chunk: event.chunk,
                builds: existingBuilds,
                buildByDrv,
              });
              const batchEntries: Array<{
                buildId: string;
                attemptId: string | null;
                chunk: string;
                workflow?: string;
                step?: number;
              }> = [];
              for (const entry of attributed) {
                const validAttemptId = await lookupValidAttemptId(event.attemptId, entry.build.id);
                const assignment = workflowPlan.stepByBuildId.get(entry.build.id);
                batchEntries.push({
                  buildId: entry.build.id,
                  attemptId: validAttemptId,
                  chunk: entry.chunk,
                  ...(assignment ? { workflow: assignment.workflowId, step: assignment.step } : {}),
                });
              }
              appendedChunks += await emitAttributedLogChunksBatch({
                deps,
                evaluationId: evaluation.id,
                stream: event.stream,
                timestamp,
                quota,
                entries: batchEntries,
              });
            } else if (deps.onLogFrame) {
              await deps.onLogFrame(evaluation.id, {
                type: "data",
                cursor: 0,
                stream: event.stream,
                chunk: event.chunk,
                timestamp,
              });
            }
          } else if (event.failureMessage && deps.onLogFrame) {
            await deps.onLogFrame(evaluation.id, {
              type: "data",
              cursor: 0,
              stream: event.stream,
              chunk: `${event.failureMessage}\n`,
              timestamp,
            });
          }
          continue;
        }
        const validAttemptId = await lookupValidAttemptId(event.attemptId, targetBuild.id);
        if (validAttemptId) {
          await recordAttemptHeartbeat(deps.db, { attemptId: validAttemptId, timestamp });
        }
        if (event.chunk && event.chunk.length > 0) {
          const assignment = workflowPlan.stepByBuildId.get(targetBuild.id);
          await emitLogChunks({
            deps,
            buildId: targetBuild.id,
            evaluationId: evaluation.id,
            attemptId: validAttemptId,
            stream: event.stream,
            chunk: event.chunk,
            timestamp,
            workflow: assignment?.workflowId,
            step: assignment?.step,
            quota,
          });
          appendedChunks += 1;
        }
        if (event.status) {
          if (terminalStatusSet.has(event.status)) {
            pendingTerminal.push({
              buildId: targetBuild.id,
              status: event.status,
              finishedAt: timestamp,
              validAttemptId,
              failureKind: event.failureKind ?? null,
              failureMessage: event.failureMessage ?? null,
              exitCode: event.exitCode ?? null,
            });
          } else {
            await deps.db.run("UPDATE builds SET status = ?, updated_at = ? WHERE id = ?", [
              event.status,
              timestamp,
              targetBuild.id,
            ]);
          }
          updatedBuilds += 1;
        }
      }

      if (pendingTerminal.length > 0) {
        // Persist all terminal transitions first so DAG propagation runs once per batch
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
        }
        for (const id of dag.dependencyFailedBuildIds) {
          dependencyFailedBuildIds.add(id);
        }
        for (let i = 0; i < pendingTerminal.length; i += 1) {
          const entry = pendingTerminal[i]!;
          if (entry.validAttemptId) {
            const attemptStatus =
              entry.status === "succeeded" || entry.status === "cached"
                ? "succeeded"
                : entry.status === "cancelled"
                  ? "cancelled"
                  : entry.status === "aborted_infra"
                    ? "infra_error"
                    : "build_error";
            await completeAttempt(deps.db, {
              attemptId: entry.validAttemptId,
              status: attemptStatus,
              failureKind: entry.failureKind,
              failureMessage: entry.failureMessage,
              exitCode: entry.exitCode,
              finishedAt: entry.finishedAt,
            });
          }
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

    return c.json({
      ok: true,
      appendedChunks,
      updatedBuilds,
      evalEventsRecorded,
      unblockedBuildIds: [...unblockedBuildIds],
      dependencyFailedBuildIds: [...dependencyFailedBuildIds],
    });
  });

  app.post("/api/v1/ingest/complete", async (c) => {
    const auth = await authorizeGithubOidc(deps, c.req.header("authorization"));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    const bodyResult = await readBoundedJsonBody(c.req.raw, maxCompleteBodyBytes);
    if (!bodyResult.ok) {
      return c.json({ error: bodyResult.error }, bodyResult.status);
    }
    const parsed = v.safeParse(extendedIngestCompleteSchema, bodyResult.value);
    if (!parsed.success) {
      return c.json({ error: parsed.issues[0]?.message ?? "invalid complete payload" }, 400);
    }
    const body = parsed.output;
    const foundEvaluation = await getEvaluationWithOidc(deps.db, body.evaluationId);
    if (!foundEvaluation) {
      return c.json({ error: "evaluation not found" }, 404);
    }
    const { evaluation, oidcBinding } = foundEvaluation;
    if (evaluation.projectId !== auth.project.id) {
      return c.json({ error: "evaluation does not belong to authenticated repository" }, 403);
    }
    if (!oidcBindingMatches(oidcBinding, auth.oidcBinding)) {
      return c.json({ error: "evaluation is not bound to authenticated OIDC workflow run" }, 403);
    }

    const finishedAt = body.finishedAt ?? Date.now();
    const detectedFailure =
      body.status === "failed"
        ? (body.failureKind ??
          classifyNixFailure(
            body.logTail ?? body.failureMessage ?? body.evalError ?? "",
            body.exitCode,
          ))
        : null;

    if (body.attemptId && body.buildId) {
      const attemptRow = await deps.db.first<AttemptLookupRow>(
        "SELECT id, build_id, attempt_no, provider_id, runner_name, external_run_id, status FROM attempts WHERE id = ? AND build_id = ?",
        [body.attemptId, body.buildId],
      );
      if (attemptRow) {
        const attemptStatus =
          body.status === "succeeded"
            ? "succeeded"
            : body.status === "cancelled"
              ? "cancelled"
              : detectedFailure !== null && detectedFailure !== "drv_failed"
                ? "infra_error"
                : "build_error";
        await completeAttempt(deps.db, {
          attemptId: attemptRow.id,
          status: attemptStatus,
          failureKind: detectedFailure,
          failureMessage: body.failureMessage ?? body.evalError ?? null,
          exitCode: body.exitCode ?? null,
          finishedAt,
        });
      }
    }

    let fallbackResult: {
      dispatchedFallback: boolean;
      fallbackAttemptId: string | null;
      fallbackProviderId: string | null;
    } = {
      dispatchedFallback: false,
      fallbackAttemptId: null,
      fallbackProviderId: null,
    };

    let unblockedBuildIds: string[] = [];
    let dependencyFailedBuildIds: string[] = [];
    if (body.buildId && body.status === "failed" && detectedFailure !== null) {
      const targetBuild = await getBuildById(deps.db, body.buildId);
      if (
        targetBuild &&
        targetBuild.evaluationId === evaluation.id &&
        !terminalStatusSet.has(targetBuild.status) &&
        targetBuild.currentAttemptId === null &&
        !targetBuild.drvPath.startsWith("job:gha:") &&
        !targetBuild.drvPath.startsWith("fallback:gha:")
      ) {
        const finalized = await finalizeBuildOrFallback({
          deps,
          build: targetBuild,
          evaluation,
          projectSlug: auth.project.slug,
          failureKind: detectedFailure,
          finishedAt,
        });
        unblockedBuildIds = finalized.unblockedBuildIds;
        dependencyFailedBuildIds = finalized.dependencyFailedBuildIds;
        fallbackResult = {
          dispatchedFallback: finalized.dispatchedFallback,
          fallbackAttemptId: finalized.fallbackAttemptId,
          fallbackProviderId: finalized.fallbackProviderId,
        };
      }
    }

    // Keep failed/cancelled terminal when completing without buildId even if builds remain queued/running
    if (
      body.buildId !== undefined ||
      fallbackResult.dispatchedFallback ||
      body.status === "succeeded"
    ) {
      await reconcileEvaluationStatusFromBuilds({
        db: deps.db,
        evaluationId: evaluation.id,
        fallbackStatus: fallbackResult.dispatchedFallback ? "running" : body.status,
        evalError: body.evalError ?? null,
        finishedAt,
      });
    } else {
      await deps.db.run(
        `UPDATE evaluations
         SET status = ?,
             eval_error = CASE WHEN ? IS NOT NULL THEN ? WHEN ? IN ('running', 'failed') THEN eval_error ELSE NULL END,
             finished_at = ?
         WHERE id = ?`,
        [
          body.status,
          body.evalError ?? null,
          body.evalError ?? null,
          body.status,
          finishedAt,
          evaluation.id,
        ],
      );
    }
    const builds = await listBuildsForEvaluation(deps.db, evaluation.id);
    const updatedEval = (await getEvaluationById(deps.db, evaluation.id)) ?? evaluation;
    if (
      !isTerminalEvaluationStatus(evaluation.status) &&
      isTerminalEvaluationStatus(updatedEval.status) &&
      deps.onLogFrame
    ) {
      const terminalBuild =
        (body.buildId !== undefined ? builds.find((b) => b.id === body.buildId) : undefined) ??
        builds[builds.length - 1];
      const terminalPlan = terminalBuild ? assignWorkflowsAndSteps(builds) : null;
      const terminalStep =
        terminalBuild && terminalPlan
          ? terminalPlan.stepByBuildId.get(terminalBuild.id)
          : undefined;
      await deps.onLogFrame(evaluation.id, {
        type: "control",
        state: "eof",
        outcome: updatedEval.status === "succeeded" ? "success" : "failed",
        ...(terminalStep
          ? {
              workflow: terminalStep.workflowId,
              step: terminalStep.step,
              kind: "user",
              message: terminalBuild?.nixName ?? terminalBuild?.attrPath ?? "Step completed",
            }
          : {}),
      });
    }
    await deps.onEvaluationUpdated?.({
      evaluation: updatedEval,
      builds,
      ...(body.buildId !== undefined
        ? { changedBuildIds: [body.buildId, ...unblockedBuildIds, ...dependencyFailedBuildIds] }
        : {}),
    });
    return c.json({
      evaluation: updatedEval,
      builds,
      failureKind: detectedFailure,
      ...fallbackResult,
    });
  });
}
