import { Hono } from "hono";
import type { Build, Evaluation, SpindleLogFrame } from "@unici/shared";
import { createAtticCache } from "./caches/attic.ts";
import type { BinaryCache } from "./caches/binary-cache.ts";
import { createFirnCache } from "./caches/firn.ts";
import { createNixHttpCache } from "./caches/nix-http.ts";
import type { LoadedConfig } from "./config/config.ts";
import type { SqlDatabase } from "./db/database.ts";
import {
  findOrCreateEvaluation,
  gcLogChunksBefore,
  gcWebhookDeliveriesBefore,
  getGithubCheckRunIds,
  listAttemptsForBuild,
  listBuildsForEvaluation,
  listEvalBindings,
  releaseFailedBuildClaim,
  upsertBuildPlan,
  upsertGithubCheckRunId,
} from "./db/repository.ts";
import type { LogStreamHub, LogStreamUpgradeHandler } from "./do/log-stream.ts";
import {
  createGitHubActionsJobHydrator,
  parseGitHubActionsJobDrvPath,
  type GitHubActionsJobHydrator,
} from "./facades/github-actions-logs.ts";
import {
  createGitHubAppTokenProvider,
  fetchGitHubRepoFileText,
  fetchWorkflowRunTriggerContext,
  projectEvaluationChecks,
  type GitHubAppTokenProvider,
} from "./facades/github-checks.ts";
import { createHydraRoutes, type HydraRouteDeps } from "./facades/hydra/hydra.ts";
import { wantsJson } from "./facades/hydra/negotiation.ts";
import type { DidKeyResolver } from "./facades/spindle/auth.ts";
import {
  createSpindleJetstreamEventHandler,
  drainJetstreamBurst,
} from "./facades/spindle/jetstream.ts";
import {
  assignWorkflowsAndSteps,
  buildPipelineChannelKey,
  filterWorkflowBuilds,
} from "./facades/spindle/mapping.ts";
import {
  createSpindleRoutes,
  type SpindleDeps,
  type SpindleIdentity,
} from "./facades/spindle/spindle.ts";
import {
  createSpaRoutes,
  isApiLikePath,
  respondSpaHtml,
  spaContentSecurityPolicy,
  type SpaHtmlLoader,
} from "./http/spa.ts";
import { extractRepoFullNameFromUrl } from "./http/url.ts";
import { createGithubIngestRoutes } from "./ingest/github-oidc.ts";
import { createGithubWebhookRoutes, type GithubWebhookDeps } from "./ingest/github-webhook.ts";
import { createProviderFromServerConfig, type ComputeProvider } from "./providers/provider.ts";
import { dispatchFallback } from "./scheduler/router.ts";
import { createWorkbenchRoutes } from "./workbench/routes.ts";

export const defaultLogRetentionMs = 7 * 24 * 60 * 60 * 1000;
export const defaultMaintenanceBatchSize = 500;
export const defaultMaintenanceMaxBatches = 4;
export const defaultSpindleCatchupBudgetMs = 250;

export interface AppDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  envLookup?: (name: string) => string | undefined;
  logStreamHub?: LogStreamHub;
  logStreamUpgrade?: LogStreamUpgradeHandler;
  caches?: readonly BinaryCache[];
  providers?: readonly ComputeProvider[];
  githubAppTokens?: GitHubAppTokenProvider;
  gitHubJobHydrator?: GitHubActionsJobHydrator;
  githubInstallationId?: string;
  oidcJwksUrl?: string;
  fetchImpl?: typeof fetch;
  resolveDidKeys?: DidKeyResolver;
  spindleIdentity?: SpindleIdentity;
  spindleAdminDids?: readonly string[];
  scheduleBackground?: (promise: Promise<unknown>) => void;
  deferDbClose?: (done: Promise<unknown>) => void;
  getSpindleRepo?: SpindleDeps["getRepo"];
  onSpindleCatchupSync?: () => Promise<void>;
  loadFallbackPolicy?: GithubWebhookDeps["loadFallbackPolicy"];
  fetchAnnotations?: GithubWebhookDeps["fetchAnnotations"];
  resolveTriggerContext?: GithubWebhookDeps["resolveTriggerContext"];
  loadFlakeLock?: HydraRouteDeps["loadFlakeLock"];
  flakeLockCache?: Map<string, string | null>;
  fallbackPolicyCache?: Map<string, string | null>;
  instanceName?: string;
  loadSpaHtml?: SpaHtmlLoader;
  logChunkLimit?: number;
  maxAttempts?: number;
  heartbeatIntervalSec?: number;
  onError?: (error: unknown) => void;
}

export function createCachesFromConfig(
  config: LoadedConfig,
  envLookup: (name: string) => string | undefined = () => undefined,
): BinaryCache[] {
  return config.caches.map((entry) => {
    switch (entry.kind) {
      case "firn": {
        const manualPushToken = entry.manualPushTokenEnv
          ? (envLookup(entry.manualPushTokenEnv)?.trim() ?? null)
          : null;
        if (entry.manualPushTokenEnv && !manualPushToken) {
          throw new Error(
            `Missing push token for firn cache ${entry.id} (env: ${entry.manualPushTokenEnv})`,
          );
        }
        return createFirnCache({
          id: entry.id,
          baseUrl: entry.url,
          publicKey: entry.publicKey ?? null,
          priority: entry.priority,
          mainRefs: entry.mainRefs,
          manualPushToken,
        });
      }
      case "attic": {
        if (!entry.mainCache) {
          throw new Error(`Attic cache ${entry.id} requires mainCache`);
        }
        const jwtAlg = entry.signingAlgorithm ?? "HS256";
        const tokenSecret = entry.tokenSecretEnv
          ? (envLookup(entry.tokenSecretEnv)?.trim() ?? null)
          : null;
        if (entry.tokenSecretEnv && !tokenSecret) {
          throw new Error(
            `Missing signing key for attic cache ${entry.id} (env: ${entry.tokenSecretEnv})`,
          );
        }
        return createAtticCache({
          id: entry.id,
          baseUrl: entry.url,
          mainCache: entry.mainCache,
          prStagingCache: entry.prStagingCache ?? null,
          allowPrStagingWrite: entry.allowPrStagingWrite,
          publicKey: entry.publicKey ?? null,
          priority: entry.priority,
          jwtAlg,
          signingSecret: jwtAlg === "HS256" ? tokenSecret : null,
          signingPrivateKeyPem:
            jwtAlg === "RS256" ? (tokenSecret?.replaceAll("\\n", "\n") ?? null) : null,
          tokenTtlSec: entry.tokenTtlSec,
        });
      }
      case "nix_http":
        return createNixHttpCache({
          id: entry.id,
          url: entry.url,
          publicKey: entry.publicKey ?? null,
          priority: entry.priority,
        });
    }
  });
}

export function createProvidersFromConfig(
  config: LoadedConfig,
  envLookup: (name: string) => string | undefined,
  fetchImpl?: typeof fetch,
): ComputeProvider[] {
  const providers: ComputeProvider[] = [];
  for (const entry of config.providers) {
    if (!entry.enabled) {
      continue;
    }
    providers.push(createProviderFromServerConfig(entry, envLookup, fetchImpl));
  }
  return providers;
}

export async function runMaintenance(params: {
  db: SqlDatabase;
  nowMs?: number;
  logRetentionMs?: number;
  batchSize?: number;
  maxBatches?: number;
}): Promise<{ deletedLogChunks: number; deletedWebhookDeliveries: number }> {
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - (params.logRetentionMs ?? defaultLogRetentionMs);
  const batchSize = params.batchSize ?? defaultMaintenanceBatchSize;
  const maxBatches = params.maxBatches ?? defaultMaintenanceMaxBatches;
  let deletedLogChunks = 0;
  let deletedWebhookDeliveries = 0;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const deleted = await gcLogChunksBefore(params.db, {
      beforeCreatedAtMs: cutoffMs,
      batchSize,
    });
    deletedLogChunks += deleted;
    if (deleted < batchSize) {
      break;
    }
  }

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const deleted = await gcWebhookDeliveriesBefore(params.db, {
      beforeReceivedAtMs: cutoffMs,
      batchSize,
    });
    deletedWebhookDeliveries += deleted;
    if (deleted < batchSize) {
      break;
    }
  }

  return { deletedLogChunks, deletedWebhookDeliveries };
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const envLookup = deps.envLookup ?? (() => undefined);
  const caches = deps.caches ?? createCachesFromConfig(deps.config, envLookup);
  const providers =
    deps.providers ?? createProvidersFromConfig(deps.config, envLookup, deps.fetchImpl);
  const providersById = new Map(providers.map((provider) => [provider.id, provider]));
  const githubAppTokens =
    deps.githubAppTokens ??
    (deps.config.githubApp
      ? createGitHubAppTokenProvider({
          appId: deps.config.githubApp.appId,
          privateKeyPem: deps.config.githubApp.privateKeyPem,
          fetchImpl: deps.fetchImpl,
        })
      : undefined);

  const reportError = (error: unknown) => {
    deps.onError?.(error);
  };

  const resolveInstallationIdForRepo = async (
    repoFullName: string,
    explicitInstallationId?: string | null,
  ): Promise<string | null> => {
    const candidate =
      explicitInstallationId ??
      deps.githubInstallationId ??
      deps.config.githubApp?.installationId ??
      null;
    if (candidate) {
      return candidate;
    }
    if (!githubAppTokens) {
      return null;
    }
    return githubAppTokens.resolveRepoInstallationId(repoFullName);
  };

  const projectChecksIfConfigured = async (params: {
    evaluation: Evaluation;
    builds: Build[];
    changedBuildIds?: readonly string[];
  }): Promise<void> => {
    if (!githubAppTokens || params.builds.length === 0) {
      return;
    }
    try {
      const bindings = await listEvalBindings(deps.db, params.evaluation.id);
      const githubBinding = bindings.find(
        (binding) => binding.platform === "github" && binding.repoFullName !== null,
      );
      if (!githubBinding || githubBinding.platform !== "github" || !githubBinding.repoFullName) {
        return;
      }
      const installationId = await resolveInstallationIdForRepo(
        githubBinding.repoFullName,
        githubBinding.installationId,
      );
      if (!installationId) {
        return;
      }
      const token = await githubAppTokens.getInstallationToken(installationId);
      const existingCheckRunIds = await getGithubCheckRunIds(
        deps.db,
        params.evaluation.id,
        githubBinding.repoFullName,
      );
      await projectEvaluationChecks({
        repoFullName: githubBinding.repoFullName,
        headSha: params.evaluation.commitSha,
        evaluationId: params.evaluation.id,
        builds: params.builds,
        publicBaseUrl: deps.config.publicBaseUrl,
        token,
        existingCheckRunIds,
        changedBuildIds: params.changedBuildIds,
        onCheckRunUpserted: (externalId, checkRunId) =>
          upsertGithubCheckRunId(deps.db, {
            evaluationId: params.evaluation.id,
            externalId,
            repoFullName: githubBinding.repoFullName!,
            checkRunId,
          }),
        fetchImpl: deps.fetchImpl,
      });
    } catch (error) {
      reportError(error);
    }
  };

  const dispatchQueuedBuilds = async (params: {
    evaluation: Evaluation;
    projectSlug: string;
    builds: readonly Build[];
  }): Promise<void> => {
    if (!deps.config.claimSecret || providers.length === 0) {
      return;
    }
    let dispatchedAny = false;
    for (const build of params.builds) {
      if (build.status !== "queued") {
        continue;
      }
      // Atomically claim queued -> running so concurrent approvals cannot double-dispatch
      const claim = await deps.db.run(
        "UPDATE builds SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'",
        [Date.now(), build.id],
      );
      if (claim.changes === 0) {
        continue;
      }
      let result;
      try {
        result = await dispatchFallback({
          db: deps.db,
          providers,
          claimSecret: deps.config.claimSecret,
          serverUrl: deps.config.publicBaseUrl,
          buildId: build.id,
          evaluationId: params.evaluation.id,
          projectId: build.projectId,
          projectSlug: params.projectSlug,
          attrPath: build.attrPath,
          system: build.system,
          drvPath: build.drvPath,
          gitRef: params.evaluation.gitRef,
          commitSha: params.evaluation.commitSha,
          trustTier: build.trustTier,
        });
      } catch (error) {
        await releaseFailedBuildClaim(deps.db, build.id);
        throw error;
      }
      if (!result.dispatched) {
        await releaseFailedBuildClaim(deps.db, build.id);
        continue;
      }
      dispatchedAny = true;
    }
    if (dispatchedAny) {
      await deps.db.run(
        "UPDATE evaluations SET status = CASE WHEN status = 'pending' THEN 'running' ELSE status END WHERE id = ?",
        [params.evaluation.id],
      );
    }
  };

  const onLogFrame = deps.logStreamHub
    ? async (evaluationId: string, frame: SpindleLogFrame) => {
        const channelKey = buildPipelineChannelKey(evaluationId);
        if (frame.type === "control" && frame.state === "eof") {
          const hasTerminalStep =
            frame.outcome !== undefined && frame.workflow !== undefined && frame.step !== undefined;
          if (hasTerminalStep) {
            await deps.logStreamHub!.broadcast(channelKey, frame);
          }
          await deps.logStreamHub!.closeChannel(
            channelKey,
            frame.message,
            hasTerminalStep ? { notifyFrame: false } : undefined,
          );
          return;
        }
        await deps.logStreamHub!.broadcast(channelKey, frame);
      }
    : undefined;

  const onLogFrames = deps.logStreamHub
    ? async (evaluationId: string, frames: readonly SpindleLogFrame[]) => {
        const channelKey = buildPipelineChannelKey(evaluationId);
        if (deps.logStreamHub!.broadcastBatch) {
          await deps.logStreamHub!.broadcastBatch(channelKey, frames);
          return;
        }
        for (const frame of frames) {
          await deps.logStreamHub!.broadcast(channelKey, frame);
        }
      }
    : undefined;

  app.use("*", async (c, next) => {
    await next();
    // WebSocket upgrade responses (101) carry immutable headers and a webSocket slot in workerd
    if (c.res.status === 101) {
      return;
    }
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    const contentType = c.res.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().startsWith("text/html")) {
      c.header("Content-Security-Policy", spaContentSecurityPolicy);
    }
  });

  app.onError((error, c) => {
    reportError(error);
    const accept = (c.req.header("accept") ?? "").toLowerCase();
    if (accept.includes("text/html") && !accept.includes("application/json")) {
      return c.text("Internal Server Error", 500);
    }
    return c.json({ error: "InternalServerError", message: "Internal server error" }, 500);
  });

  app.notFound((c) => {
    if (c.req.method === "GET" && !isApiLikePath(c.req.path) && !wantsJson(c)) {
      return respondSpaHtml(c, deps.loadSpaHtml, 404);
    }
    return c.json({ error: "NotFound", message: "Not found" }, 404);
  });

  app.get("/healthz", (c) => c.json({ service: "unici", status: "ok" }));

  app.route(
    "/",
    createGithubIngestRoutes({
      db: deps.db,
      config: deps.config,
      caches,
      providers,
      githubAppTokens,
      githubInstallationId: deps.githubInstallationId,
      oidcJwksUrl: deps.oidcJwksUrl,
      fetchImpl: deps.fetchImpl,
      maxAttempts: deps.maxAttempts,
      heartbeatIntervalSec: deps.heartbeatIntervalSec,
      onLogFrame,
      onLogFrames,
      onEvaluationUpdated: projectChecksIfConfigured,
    }),
  );

  const maxRepoFileCacheEntries = 256;
  const setBoundedCacheEntry = (
    cache: Map<string, string | null>,
    key: string,
    value: string | null,
  ) => {
    if (cache.size >= maxRepoFileCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, value);
  };
  const fallbackPolicyCache = deps.fallbackPolicyCache ?? new Map<string, string | null>();
  const defaultLoadFallbackPolicy: GithubWebhookDeps["loadFallbackPolicy"] = githubAppTokens
    ? async ({ repoFullName, commitSha, installationId }) => {
        const cacheKey = `${repoFullName.toLowerCase()}@${commitSha}`;
        if (fallbackPolicyCache.has(cacheKey)) {
          return fallbackPolicyCache.get(cacheKey) ?? null;
        }
        const resolvedInstallationId = await resolveInstallationIdForRepo(
          repoFullName,
          installationId,
        );
        if (!resolvedInstallationId) {
          return null;
        }
        const token = await githubAppTokens.getInstallationToken(resolvedInstallationId);
        const content = await fetchGitHubRepoFileText({
          repoFullName,
          filePath: ".unici.toml",
          ref: commitSha,
          token,
          fetchImpl: deps.fetchImpl,
        });
        setBoundedCacheEntry(fallbackPolicyCache, cacheKey, content);
        return content;
      }
    : undefined;

  const defaultResolveTriggerContext: GithubWebhookDeps["resolveTriggerContext"] = githubAppTokens
    ? async ({ repoFullName, workflowRunId, installationId }) => {
        const resolvedInstallationId = await resolveInstallationIdForRepo(
          repoFullName,
          installationId,
        );
        if (!resolvedInstallationId) {
          return { trigger: null, prNumber: null, isForkPr: true };
        }
        const token = await githubAppTokens.getInstallationToken(resolvedInstallationId);
        return fetchWorkflowRunTriggerContext({
          repoFullName,
          workflowRunId,
          token,
          fetchImpl: deps.fetchImpl,
        });
      }
    : undefined;

  const flakeLockCache = deps.flakeLockCache ?? new Map<string, string | null>();
  const defaultLoadFlakeLock: HydraRouteDeps["loadFlakeLock"] = githubAppTokens
    ? async (evaluation) => {
        try {
          const bindings = await listEvalBindings(deps.db, evaluation.id);
          const githubBinding = bindings.find(
            (binding) => binding.platform === "github" && binding.repoFullName !== null,
          );
          if (
            !githubBinding ||
            githubBinding.platform !== "github" ||
            !githubBinding.repoFullName
          ) {
            return null;
          }
          const cacheKey = `${githubBinding.repoFullName.toLowerCase()}@${evaluation.commitSha}`;
          if (flakeLockCache.has(cacheKey)) {
            return flakeLockCache.get(cacheKey) ?? null;
          }
          const installationId = await resolveInstallationIdForRepo(
            githubBinding.repoFullName,
            githubBinding.installationId,
          );
          if (!installationId) {
            return null;
          }
          const token = await githubAppTokens.getInstallationToken(installationId);
          const content = await fetchGitHubRepoFileText({
            repoFullName: githubBinding.repoFullName,
            filePath: "flake.lock",
            ref: evaluation.commitSha,
            token,
            fetchImpl: deps.fetchImpl,
          });
          setBoundedCacheEntry(flakeLockCache, cacheKey, content);
          return content;
        } catch (error) {
          reportError(error);
          return null;
        }
      }
    : undefined;

  const loadFlakeLock = deps.loadFlakeLock ?? defaultLoadFlakeLock;

  app.route(
    "/",
    createGithubWebhookRoutes({
      db: deps.db,
      config: deps.config,
      providers,
      githubAppTokens,
      fetchImpl: deps.fetchImpl,
      loadFallbackPolicy: deps.loadFallbackPolicy ?? defaultLoadFallbackPolicy,
      fetchAnnotations: deps.fetchAnnotations,
      resolveTriggerContext: deps.resolveTriggerContext ?? defaultResolveTriggerContext,
      onEvaluationUpdated: projectChecksIfConfigured,
    }),
  );

  const onSpindleCatchupSync =
    deps.onSpindleCatchupSync ??
    (deps.config.spindle.enabled
      ? async () => {
          await drainJetstreamBurst({
            db: deps.db,
            endpoint: deps.config.spindle.jetstreamUrl,
            maxDurationMs: defaultSpindleCatchupBudgetMs,
            onEvent: createSpindleJetstreamEventHandler({ db: deps.db }),
            onError: reportError,
          });
        }
      : undefined);

  const gitHubJobHydrator =
    deps.gitHubJobHydrator ??
    (githubAppTokens ? createGitHubActionsJobHydrator({ fetchImpl: deps.fetchImpl }) : undefined);

  app.route(
    "/",
    createSpindleRoutes({
      db: deps.db,
      config: deps.config,
      logStreamHub: deps.logStreamHub,
      logStreamUpgrade: deps.logStreamUpgrade,
      resolveDidKeys: deps.resolveDidKeys,
      fetchImpl: deps.fetchImpl,
      identity: deps.spindleIdentity,
      adminDids: deps.spindleAdminDids ?? deps.config.spindle.adminDids,
      scheduleBackground: deps.scheduleBackground,
      getRepo: deps.getSpindleRepo,
      onCatchupSync: onSpindleCatchupSync,
      onCatchupError: reportError,
      hydrateGitHubJob:
        githubAppTokens && gitHubJobHydrator
          ? async ({ project, bindings, build }) => {
              if (!build.drvPath) {
                return null;
              }
              const parsedJob = parseGitHubActionsJobDrvPath(build.drvPath);
              if (!parsedJob) {
                return null;
              }
              const githubBinding = bindings.find(
                (binding) => binding.platform === "github" && binding.repoFullName !== null,
              );
              const repoFullName =
                (githubBinding?.platform === "github" ? githubBinding.repoFullName : null) ??
                (project.forge === "github"
                  ? (extractRepoFullNameFromUrl(project.repoUrl) ?? project.slug)
                  : null);
              if (!repoFullName) {
                return null;
              }
              const installationId = await resolveInstallationIdForRepo(
                repoFullName,
                githubBinding?.platform === "github" ? githubBinding.installationId : null,
              );
              if (!installationId) {
                return null;
              }
              const token = await githubAppTokens.getInstallationToken(installationId);
              return gitHubJobHydrator.hydrate({
                repoFullName,
                runId: parsedJob.runId,
                runAttempt: parsedJob.runAttempt,
                jobKey: parsedJob.jobKey,
                buildCreatedAtMs: build.createdAt,
                token,
              });
            }
          : undefined,
      onApprove: async ({ evaluation, project, approved }) => {
        if (!approved) {
          return;
        }
        const builds = await listBuildsForEvaluation(deps.db, evaluation.id);
        await dispatchQueuedBuilds({ evaluation, projectSlug: project.slug, builds });
      },
      onRetry: async ({ originalEvaluation, project, jobId, workflows }) => {
        const retried = await findOrCreateEvaluation(deps.db, {
          projectId: project.id,
          jobsetId: originalEvaluation.jobsetId,
          commitSha: originalEvaluation.commitSha,
          gitRef: originalEvaluation.gitRef,
          flakeRef: originalEvaluation.flakeRef,
          trustTier: originalEvaluation.trustTier,
          retry: true,
        });
        const originalBuilds = await listBuildsForEvaluation(deps.db, originalEvaluation.id);
        let selectedBuilds = originalBuilds;
        let subsetRetry = false;
        if (jobId) {
          selectedBuilds = originalBuilds.filter((build) => build.id === jobId);
          subsetRetry = true;
        } else if (workflows && workflows.length > 0) {
          const matchedIds = new Set(
            filterWorkflowBuilds(assignWorkflowsAndSteps(originalBuilds), workflows).map(
              (entry) => entry.build.id,
            ),
          );
          selectedBuilds = originalBuilds.filter((build) => matchedIds.has(build.id));
          subsetRetry = true;
        }
        if (selectedBuilds.length > 0) {
          const clonedBuilds = await upsertBuildPlan(deps.db, {
            evaluationId: retried.evaluation.id,
            projectId: project.id,
            jobsetId: originalEvaluation.jobsetId,
            trustTier: originalEvaluation.trustTier,
            builds: selectedBuilds.map((build) => ({
              attrPath: build.attrPath,
              system: build.system,
              drvPath: build.drvPath,
              nixName: build.nixName,
              isCached: build.isCached,
              priority: build.priority,
              trustTier: build.trustTier,
              dependsOnDrvPaths: subsetRetry ? [] : build.dependsOnDrvPaths,
              outputs: build.outputs.map((output) => ({
                name: output.name,
                outPath: output.outPath,
                narHash: output.narHash,
                narSize: output.narSize,
              })),
            })),
          });
          await dispatchQueuedBuilds({
            evaluation: retried.evaluation,
            projectSlug: project.slug,
            builds: clonedBuilds,
          });
        }
        return retried;
      },
      onCancel: async ({ cancelledBuildIds, activeAttempts }) => {
        const targets =
          activeAttempts ??
          (
            await Promise.all(
              cancelledBuildIds.map(async (buildId) => {
                const attempts = await listAttemptsForBuild(deps.db, buildId);
                const latestAttempt = attempts[attempts.length - 1];
                if (!latestAttempt?.providerId || !latestAttempt.externalRunId) {
                  return null;
                }
                return {
                  buildId,
                  providerId: latestAttempt.providerId,
                  externalRunId: latestAttempt.externalRunId,
                };
              }),
            )
          ).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        for (const target of targets) {
          const provider = providersById.get(target.providerId);
          if (!provider) {
            continue;
          }
          try {
            await provider.cancel(target.externalRunId);
          } catch (error) {
            reportError(error);
          }
        }
      },
    }),
  );

  app.route(
    "/",
    createWorkbenchRoutes({
      db: deps.db,
      config: deps.config,
      envLookup,
      instanceName: deps.instanceName,
      logChunkLimit: deps.logChunkLimit,
      loadFlakeLock,
    }),
  );

  app.route("/", createSpaRoutes({ loadSpaHtml: deps.loadSpaHtml }));

  app.route(
    "/",
    createHydraRoutes({
      db: deps.db,
      instanceName: deps.instanceName,
      logChunkLimit: deps.logChunkLimit,
      loadSpaHtml: deps.loadSpaHtml,
      loadFlakeLock,
      deferDbClose: deps.deferDbClose,
    }),
  );

  return app;
}
