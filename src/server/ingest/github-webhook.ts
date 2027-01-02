import { Hono } from "hono";
import * as v from "valibot";
import { parseUniciToml, type UniciFallbackConfig } from "../../shared/config-schema.ts";
import type { Build, Evaluation, FailureKind, Project, TrustTier } from "../../shared/protocol.ts";
import type { LoadedConfig } from "../config/config.ts";
import { verifyGitHubWebhookSignature } from "../crypto/hmac.ts";
import type { SqlDatabase } from "../db/database.ts";
import {
  addEvalBinding,
  findOrCreateEvaluation,
  listBuildsForEvaluation,
  listProjects,
  recordWebhookDelivery,
  releaseFailedBuildClaim,
  updateProjectDefaultBranch,
  upsertBuildPlan,
  upsertJobset,
} from "../db/repository.ts";
import {
  fetchCheckRunAnnotations,
  type CheckRunAnnotation,
  type GitHubAppTokenProvider,
} from "../facades/github-checks.ts";
import { readBoundedBytes } from "../http/body.ts";
import { resolveGitHubProject } from "./github-projects.ts";
import type { ComputeProvider } from "../providers/provider.ts";
import { dispatchFallback, type DispatchFallbackResult } from "../scheduler/router.ts";

const defaultMaxWebhookBodyBytes = 5 * 1024 * 1024;
const textDecoder = new TextDecoder();

const repositoryPayloadSchema = v.object({
  full_name: v.pipe(v.string(), v.minLength(1)),
  default_branch: v.optional(v.string()),
  private: v.optional(v.boolean()),
});

const pushEventSchema = v.object({
  ref: v.string(),
  after: v.string(),
  repository: repositoryPayloadSchema,
  installation: v.optional(v.object({ id: v.number() })),
});

const pullRequestEventSchema = v.object({
  action: v.string(),
  number: v.number(),
  pull_request: v.object({
    head: v.object({
      sha: v.string(),
      ref: v.string(),
      repo: v.optional(v.nullable(v.object({ full_name: v.string() }))),
    }),
    base: v.object({
      ref: v.string(),
      repo: v.optional(v.nullable(v.object({ full_name: v.string() }))),
    }),
  }),
  repository: repositoryPayloadSchema,
  installation: v.optional(v.object({ id: v.number() })),
});

const workflowRunEventSchema = v.object({
  action: v.string(),
  workflow_run: v.object({
    id: v.number(),
    name: v.optional(v.nullable(v.string())),
    event: v.optional(v.string()),
    head_branch: v.optional(v.nullable(v.string())),
    head_sha: v.string(),
    conclusion: v.optional(v.nullable(v.string())),
    pull_requests: v.optional(
      v.array(
        v.object({
          number: v.number(),
        }),
      ),
    ),
  }),
  repository: repositoryPayloadSchema,
  installation: v.optional(v.object({ id: v.number() })),
});

const workflowJobEventSchema = v.object({
  action: v.string(),
  workflow_job: v.object({
    id: v.number(),
    run_id: v.number(),
    workflow_name: v.optional(v.nullable(v.string())),
    name: v.string(),
    head_branch: v.optional(v.nullable(v.string())),
    head_sha: v.string(),
    conclusion: v.optional(v.nullable(v.string())),
    runner_id: v.optional(v.nullable(v.number())),
    created_at: v.optional(v.nullable(v.string())),
    started_at: v.optional(v.nullable(v.string())),
    labels: v.optional(v.array(v.string()), []),
    steps: v.optional(v.array(v.unknown()), []),
  }),
  repository: repositoryPayloadSchema,
  installation: v.optional(v.object({ id: v.number() })),
});

const checkRunEventSchema = v.object({
  action: v.string(),
  check_run: v.object({
    id: v.number(),
    name: v.string(),
    head_sha: v.string(),
    external_id: v.optional(v.nullable(v.string())),
  }),
  repository: repositoryPayloadSchema,
  installation: v.optional(v.object({ id: v.number() })),
});

export interface WorkflowJobClassificationInput {
  conclusion: string | null | undefined;
  runnerId: number | null | undefined;
  stepsCount: number;
  annotations: readonly Pick<CheckRunAnnotation, "message" | "title">[];
}

export function classifyWorkflowJobFailure(
  input: WorkflowJobClassificationInput,
): FailureKind | null {
  if (input.conclusion !== "cancelled" && input.conclusion !== "failure") {
    return null;
  }
  const combined = input.annotations
    .map((annotation) => `${annotation.title ?? ""} ${annotation.message}`)
    .join("\n")
    .toLowerCase();

  if (
    combined.includes("not acquired by runner") &&
    (input.runnerId === null || input.runnerId === undefined || input.runnerId === 0) &&
    input.stepsCount === 0
  ) {
    return "runner_not_acquired";
  }
  if (combined.includes("exceeded the maximum execution time")) {
    return "execution_timeout";
  }
  if (combined.includes("lost communication") || combined.includes("shutdown signal")) {
    return "runner_lost";
  }
  // Cancellations and failures without matching runner-infra annotations are not auto-retried
  return null;
}

export function mapRunnerLabelsToSystem(labels: readonly string[]): string | null {
  const normalized = labels
    .map((raw) => raw.toLowerCase().trim())
    .filter((label) => label.length > 0);
  const hasArmHint = normalized.some(
    (label) =>
      label === "arm64" ||
      label === "aarch64" ||
      label.includes("-arm64") ||
      label.includes("-aarch64") ||
      (label.startsWith("ubuntu-") && label.includes("-arm")),
  );
  const hasX64Hint = normalized.some(
    (label) =>
      label === "x64" ||
      label === "x86_64" ||
      label === "intel" ||
      label.endsWith("-intel") ||
      label.endsWith("-x64") ||
      label.endsWith("-x86_64"),
  );

  // Check Intel/x64 macOS hints before generic macos-* prefixes (macos-26-intel, macos-15-intel, macos-13)
  const hasMacosLabel = normalized.some((label) => label.startsWith("macos-"));
  if (hasMacosLabel) {
    if (
      normalized.some((label) => label.startsWith("macos-13")) ||
      normalized.some(
        (label) =>
          label.startsWith("macos-") &&
          (label.endsWith("-intel") || label.endsWith("-x64") || label.endsWith("-x86_64")),
      ) ||
      (hasX64Hint && !hasArmHint)
    ) {
      return "x86_64-darwin";
    }
    return "aarch64-darwin";
  }

  // Nix does not build natively on Windows, and standalone xcode-* labels pair with macos-*
  if (normalized.some((label) => label.startsWith("ubuntu-"))) {
    return hasArmHint ? "aarch64-linux" : "x86_64-linux";
  }
  return null;
}

async function resolveWebhookProject(
  deps: GithubWebhookDeps,
  projects: readonly Project[],
  repository: v.InferOutput<typeof repositoryPayloadSchema>,
): Promise<Project | null> {
  const defaultBranch = repository.default_branch?.trim();
  const validDefaultBranch = defaultBranch && defaultBranch.length > 0 ? defaultBranch : undefined;
  const resolved = await resolveGitHubProject({
    db: deps.db,
    projects,
    repoFullName: repository.full_name,
    allowedOwners: deps.config.allowedOwners,
    defaultBranch: validDefaultBranch,
    visibility: repository.private === false ? "public" : "private",
  });
  if (!resolved.ok) {
    return null;
  }
  if (
    validDefaultBranch !== undefined &&
    (resolved.project.defaultBranch !== validDefaultBranch ||
      resolved.project.defaultBranchConfirmed !== true)
  ) {
    await updateProjectDefaultBranch(deps.db, {
      projectId: resolved.project.id,
      defaultBranch: validDefaultBranch,
      confirmed: true,
    });
    return {
      ...resolved.project,
      defaultBranch: validDefaultBranch,
      defaultBranchConfirmed: true,
    };
  }
  return resolved.project;
}

interface ExistingEvalRow {
  id: string;
  commit_sha: string;
  created_at: number;
  git_ref: string | null;
}

async function isCommitSuperseded(params: {
  db: SqlDatabase;
  projectId: string;
  commitSha: string;
  gitRef: string | null;
  prNumber: number | null;
  jobTimestampMs: number | null;
}): Promise<boolean> {
  const current = await params.db.first<ExistingEvalRow>(
    "SELECT id, commit_sha, created_at, git_ref FROM evaluations WHERE project_id = ? AND commit_sha = ? ORDER BY created_at DESC LIMIT 1",
    [params.projectId, params.commitSha],
  );
  const referenceMs = current?.created_at ?? params.jobTimestampMs;
  if (referenceMs === null) {
    return false;
  }
  if (params.prNumber !== null) {
    const newerPr = await params.db.first<{ commit_sha: string; created_at: number }>(
      `SELECT e.commit_sha, e.created_at
       FROM evaluations e
       INNER JOIN eval_bindings b ON b.evaluation_id = e.id
       WHERE e.project_id = ? AND b.platform = 'github' AND b.pr_number = ?
       ORDER BY e.created_at DESC LIMIT 1`,
      [params.projectId, params.prNumber],
    );
    if (newerPr && newerPr.commit_sha !== params.commitSha && newerPr.created_at > referenceMs) {
      return true;
    }
  }
  if (params.gitRef !== null) {
    const newerRef = await params.db.first<{ commit_sha: string; created_at: number }>(
      `SELECT commit_sha, created_at
       FROM evaluations
       WHERE project_id = ? AND git_ref = ?
       ORDER BY created_at DESC LIMIT 1`,
      [params.projectId, params.gitRef],
    );
    if (newerRef && newerRef.commit_sha !== params.commitSha && newerRef.created_at > referenceMs) {
      return true;
    }
  }
  return false;
}

export interface GithubWebhookDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  providers?: readonly ComputeProvider[];
  githubAppTokens?: GitHubAppTokenProvider;
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
  loadFallbackPolicy?: (params: {
    project: Project;
    repoFullName: string;
    commitSha: string;
    installationId?: string | null;
  }) => Promise<UniciFallbackConfig | string | null>;
  fetchAnnotations?: (params: {
    repoFullName: string;
    checkRunId: number;
    installationId: string | null;
  }) => Promise<CheckRunAnnotation[]>;
  resolveTriggerContext?: (params: {
    repoFullName: string;
    workflowRunId: number;
    installationId: string | null;
  }) => Promise<{ trigger: string | null; prNumber: number | null; isForkPr: boolean }>;
  dispatchFallbackFn?: typeof dispatchFallback;
  onPush?: (
    event: v.InferOutput<typeof pushEventSchema>,
    project: Project | null,
  ) => void | Promise<void>;
  onPullRequest?: (
    event: v.InferOutput<typeof pullRequestEventSchema>,
    project: Project | null,
  ) => void | Promise<void>;
  onWorkflowRun?: (
    event: v.InferOutput<typeof workflowRunEventSchema>,
    project: Project | null,
  ) => void | Promise<void>;
  onCheckRunRerequested?: (
    event: v.InferOutput<typeof checkRunEventSchema>,
    project: Project | null,
  ) => void | Promise<void>;
  onEvaluationUpdated?: (params: {
    evaluation: Evaluation;
    builds: Build[];
  }) => void | Promise<void>;
}

async function resolveFallbackPolicy(
  deps: GithubWebhookDeps,
  params: {
    project: Project;
    repoFullName: string;
    commitSha: string;
    installationId?: string | null;
  },
): Promise<UniciFallbackConfig | null> {
  if (!deps.loadFallbackPolicy) {
    return null;
  }
  const loaded = await deps.loadFallbackPolicy(params);
  if (loaded === null) {
    return null;
  }
  if (typeof loaded === "string") {
    return parseUniciToml(loaded).fallback;
  }
  return loaded;
}

function isWorkflowExcluded(
  workflowName: string | null | undefined,
  excludeWorkflows: readonly string[],
): boolean {
  if (!workflowName || excludeWorkflows.length === 0) {
    return false;
  }
  const normalized = workflowName.toLowerCase().trim();
  return excludeWorkflows.some((entry) => entry.toLowerCase().trim() === normalized);
}

function isTriggerAllowed(trigger: string | null, allowedTriggers: readonly string[]): boolean {
  if (allowedTriggers.length === 0) {
    return true;
  }
  if (!trigger) {
    return false;
  }
  const normalized = trigger.toLowerCase().trim();
  return allowedTriggers.some((entry) => entry.toLowerCase().trim() === normalized);
}

async function loadJobAnnotations(
  deps: GithubWebhookDeps,
  params: {
    repoFullName: string;
    checkRunId: number;
    installationId: string | null;
  },
): Promise<CheckRunAnnotation[]> {
  if (deps.fetchAnnotations) {
    return deps.fetchAnnotations(params);
  }
  if (!deps.githubAppTokens || !params.installationId) {
    return [];
  }
  const token = await deps.githubAppTokens.getInstallationToken(params.installationId);
  return fetchCheckRunAnnotations({
    repoFullName: params.repoFullName,
    checkRunId: params.checkRunId,
    token,
    fetchImpl: deps.fetchImpl,
  });
}

export function createGithubWebhookRoutes(deps: GithubWebhookDeps): Hono {
  const app = new Hono();

  app.post("/api/v1/webhooks/github", async (c) => {
    const secret = deps.config.webhooks.githubSecret;
    if (!secret) {
      return c.json({ error: "webhook secret not configured" }, 503);
    }
    const maxBodyBytes = deps.maxBodyBytes ?? defaultMaxWebhookBodyBytes;
    const rawBodyResult = await readBoundedBytes(c.req.raw, maxBodyBytes, "webhook body");
    if (!rawBodyResult.ok) {
      return c.json({ error: rawBodyResult.error }, rawBodyResult.status);
    }
    const rawBody = rawBodyResult.value;
    const signatureHeader = c.req.header("x-hub-signature-256");
    const valid = await verifyGitHubWebhookSignature({
      payload: rawBody,
      signatureHeader,
      secret,
    });
    if (!valid) {
      return c.json({ error: "invalid webhook signature" }, 401);
    }

    const eventName = c.req.header("x-github-event") ?? "";
    const deliveryId = c.req.header("x-github-delivery")?.trim();
    if (deliveryId && deliveryId.length > 0) {
      // Record delivery IDs only after HMAC verification so invalid requests cannot poison them
      const firstSeen = await recordWebhookDelivery(deps.db, {
        provider: "github",
        deliveryId,
        eventName,
      });
      if (!firstSeen) {
        return c.json({ ok: true, event: eventName, skipped: "duplicate delivery" });
      }
    }
    let payload: unknown;
    try {
      payload = JSON.parse(textDecoder.decode(rawBody));
    } catch {
      return c.json({ error: "invalid JSON payload" }, 400);
    }

    const projects = await listProjects(deps.db);

    if (eventName === "push") {
      const parsed = v.safeParse(pushEventSchema, payload);
      if (!parsed.success) {
        return c.json({ error: parsed.issues[0]?.message ?? "invalid push payload" }, 400);
      }
      const project = await resolveWebhookProject(deps, projects, parsed.output.repository);
      await deps.onPush?.(parsed.output, project);
      return c.json({ ok: true, event: "push", handled: project !== null });
    }

    if (eventName === "pull_request") {
      const parsed = v.safeParse(pullRequestEventSchema, payload);
      if (!parsed.success) {
        return c.json({ error: parsed.issues[0]?.message ?? "invalid pull_request payload" }, 400);
      }
      const project = await resolveWebhookProject(deps, projects, parsed.output.repository);
      await deps.onPullRequest?.(parsed.output, project);
      return c.json({ ok: true, event: "pull_request", handled: project !== null });
    }

    if (eventName === "workflow_run") {
      const parsed = v.safeParse(workflowRunEventSchema, payload);
      if (!parsed.success) {
        return c.json({ error: parsed.issues[0]?.message ?? "invalid workflow_run payload" }, 400);
      }
      const project = await resolveWebhookProject(deps, projects, parsed.output.repository);
      await deps.onWorkflowRun?.(parsed.output, project);
      return c.json({ ok: true, event: "workflow_run", handled: project !== null });
    }

    if (eventName === "check_run") {
      const parsed = v.safeParse(checkRunEventSchema, payload);
      if (!parsed.success) {
        return c.json({ error: parsed.issues[0]?.message ?? "invalid check_run payload" }, 400);
      }
      if (parsed.output.action !== "rerequested") {
        return c.json({ ok: true, event: "check_run", skipped: "action ignored" });
      }
      const project = await resolveWebhookProject(deps, projects, parsed.output.repository);
      await deps.onCheckRunRerequested?.(parsed.output, project);
      return c.json({ ok: true, event: "check_run", handled: project !== null });
    }

    if (eventName === "workflow_job") {
      const parsed = v.safeParse(workflowJobEventSchema, payload);
      if (!parsed.success) {
        return c.json({ error: parsed.issues[0]?.message ?? "invalid workflow_job payload" }, 400);
      }
      const job = parsed.output.workflow_job;
      if (
        parsed.output.action !== "completed" ||
        (job.conclusion !== "cancelled" && job.conclusion !== "failure")
      ) {
        return c.json({
          ok: true,
          event: "workflow_job",
          skipped: "not a failed/cancelled completion",
        });
      }
      const repoFullName = parsed.output.repository.full_name;
      const system = mapRunnerLabelsToSystem(job.labels);
      if (!system) {
        return c.json({ ok: true, event: "workflow_job", skipped: "unmapped runner labels" });
      }
      const project = await resolveWebhookProject(deps, projects, parsed.output.repository);
      if (!project) {
        return c.json({ ok: true, event: "workflow_job", skipped: "untracked repository" });
      }
      const installationId =
        parsed.output.installation?.id !== undefined
          ? String(parsed.output.installation.id)
          : (deps.config.githubApp?.installationId ?? null);
      const policy = await resolveFallbackPolicy(deps, {
        project,
        repoFullName,
        commitSha: job.head_sha,
        installationId,
      });
      if (!policy || !policy.enabled) {
        return c.json({ ok: true, event: "workflow_job", skipped: "fallback disabled" });
      }
      if (policy.systems.length > 0 && !policy.systems.includes(system)) {
        return c.json({ ok: true, event: "workflow_job", skipped: "system excluded" });
      }
      if (isWorkflowExcluded(job.workflow_name, policy.exclude_workflows)) {
        return c.json({ ok: true, event: "workflow_job", skipped: "workflow excluded" });
      }
      const triggerContext = deps.resolveTriggerContext
        ? await deps.resolveTriggerContext({
            repoFullName,
            workflowRunId: job.run_id,
            installationId,
          })
        : { trigger: null, prNumber: null, isForkPr: true };

      if (!isTriggerAllowed(triggerContext.trigger, policy.triggers)) {
        return c.json({ ok: true, event: "workflow_job", skipped: "trigger excluded" });
      }

      const gitRef = job.head_branch ? `refs/heads/${job.head_branch}` : null;
      const rawJobTime = job.created_at ?? job.started_at;
      const parsedJobTime = rawJobTime ? Date.parse(rawJobTime) : Number.NaN;
      const jobTimestampMs = Number.isFinite(parsedJobTime) ? parsedJobTime : null;
      const superseded = await isCommitSuperseded({
        db: deps.db,
        projectId: project.id,
        commitSha: job.head_sha,
        gitRef,
        prNumber: triggerContext.prNumber,
        jobTimestampMs,
      });
      if (superseded) {
        return c.json({ ok: true, event: "workflow_job", skipped: "superseded commit" });
      }

      const annotations = await loadJobAnnotations(deps, {
        repoFullName,
        checkRunId: job.id,
        installationId,
      });
      const failureKind = classifyWorkflowJobFailure({
        conclusion: job.conclusion,
        runnerId: job.runner_id,
        stepsCount: job.steps.length,
        annotations,
      });
      if (failureKind === null) {
        return c.json({
          ok: true,
          event: "workflow_job",
          skipped:
            job.conclusion === "cancelled" ? "user-initiated cancellation" : "non-infra failure",
        });
      }

      const trustTier: TrustTier =
        triggerContext.isForkPr ||
        triggerContext.prNumber !== null ||
        job.head_branch !== project.defaultBranch
          ? "ephemeral_sandboxed"
          : "trusted_only";
      const jobset = await upsertJobset(deps.db, {
        projectId: project.id,
        name: job.head_branch ?? project.defaultBranch,
        branch: job.head_branch ?? project.defaultBranch,
      });
      const { evaluation } = await findOrCreateEvaluation(deps.db, {
        projectId: project.id,
        jobsetId: jobset.id,
        commitSha: job.head_sha,
        gitRef,
        trustTier,
      });
      await addEvalBinding(deps.db, {
        evaluationId: evaluation.id,
        platform: "github",
        repoFullName,
        installationId,
        workflowRunId: String(job.run_id),
        prNumber: triggerContext.prNumber,
        externalRef: String(job.id),
      });
      const drvPath = `fallback:gha:${job.run_id}:${job.id}`;
      const builds = await upsertBuildPlan(deps.db, {
        evaluationId: evaluation.id,
        projectId: project.id,
        jobsetId: jobset.id,
        trustTier,
        builds: [
          {
            attrPath: job.name,
            system,
            drvPath,
            nixName: job.name,
            trustTier,
            outputs: [],
          },
        ],
      });
      const build = builds.find((entry) => entry.drvPath === drvPath);
      if (!build) {
        return c.json({ error: "failed to materialize fallback build" }, 500);
      }

      const claimSecret = deps.config.claimSecret;
      const providers = deps.providers ?? [];
      if (!claimSecret || providers.length === 0) {
        return c.json({
          ok: true,
          event: "workflow_job",
          failureKind,
          system,
          dispatched: false,
          reason: "fallback scheduler not configured",
        });
      }

      // Atomically claim queued -> running before creating an attempt so concurrent deliveries cannot double-dispatch
      const claimBuild = await deps.db.run(
        "UPDATE builds SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'",
        [Date.now(), build.id],
      );
      if (claimBuild.changes === 0) {
        return c.json({
          ok: true,
          event: "workflow_job",
          failureKind,
          system,
          dispatched: false,
          reason: "build already dispatched or finished",
        });
      }

      const dispatcher = deps.dispatchFallbackFn ?? dispatchFallback;
      let dispatchResult: DispatchFallbackResult;
      try {
        dispatchResult = await dispatcher({
          db: deps.db,
          providers,
          claimSecret,
          serverUrl: deps.config.publicBaseUrl,
          buildId: build.id,
          evaluationId: evaluation.id,
          projectId: project.id,
          projectSlug: project.slug,
          attrPath: build.attrPath,
          system,
          drvPath: build.drvPath,
          gitRef,
          commitSha: job.head_sha,
          trustTier,
        });
      } catch (error) {
        await releaseFailedBuildClaim(deps.db, build.id);
        throw error;
      }
      if (!dispatchResult.dispatched) {
        await releaseFailedBuildClaim(deps.db, build.id);
      }

      if (dispatchResult.dispatched && deps.onEvaluationUpdated) {
        const refreshedBuilds = await listBuildsForEvaluation(deps.db, evaluation.id);
        await deps.onEvaluationUpdated({ evaluation, builds: refreshedBuilds });
      }

      return c.json({
        ok: true,
        event: "workflow_job",
        failureKind,
        system,
        dispatched: dispatchResult.dispatched,
        ...(dispatchResult.dispatched
          ? {
              providerId: dispatchResult.providerId,
              attemptId: dispatchResult.attempt.id,
              externalRunId: dispatchResult.externalRunId,
            }
          : { reason: dispatchResult.reason }),
      });
    }

    return c.json({ ok: true, event: eventName, skipped: "unhandled event" });
  });

  return app;
}
