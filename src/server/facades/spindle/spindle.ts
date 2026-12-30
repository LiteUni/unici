import { Hono } from "hono";
import * as v from "valibot";
import type { LoadedConfig } from "../../config/config.ts";
import {
  buildDidWebDocument,
  exportP256PublicKeyIdentity,
  importEs256PrivateKey,
} from "../../crypto/jwt.ts";
import type { SqlDatabase } from "../../db/database.ts";
import type { LogChunkRecord } from "../../db/repository.ts";
import {
  addEvalBinding,
  findOrCreateEvaluation,
  getProjectBySlug,
  listBuildsForEvaluation,
  listEvalBindings,
  upsertJobset,
  upsertProject,
} from "../../db/repository.ts";
import type { LogStreamHub, LogStreamUpgradeHandler } from "../../do/log-stream.ts";
import { readBoundedJsonBody } from "../../http/body.ts";
import type {
  EvalBinding,
  Evaluation,
  Project,
  SpindleDeclareRepo,
  SpindleNotifyEvent,
} from "../../../shared/protocol.ts";
import {
  spindleApprovePipelineSchema,
  spindleCancelPipelineSchema,
  spindleDeclareRepoSchema,
  spindleNotifyEventSchema,
  spindleRetryPipelineSchema,
  spindleTriggerPipelineSchema,
} from "../../../shared/protocol.ts";
import type { DidKeyResolver } from "./auth.ts";
import {
  createDidResolver,
  isCallerAuthorizedForRepo,
  isDidAllowedByAdmission,
  normalizeKnotDid,
  validateKnotHostOrDid,
  verifySpindleServiceAuth,
} from "./auth.ts";
import {
  buildLogBackfillFrames,
  buildPipelineChannelKey,
  buildTangledProjectSlug,
  buildWorkflowDefinition,
  isTerminalEvaluationStatus,
  mapBuildsToSpindleJobs,
  mapEvaluationToPipelineSummary,
  parseRepoParam,
  parseSlugToRepo,
  spindleVirtualWorkflowName,
  spindleVirtualWorkflowPath,
} from "./mapping.ts";

export interface SpindleRepoRegistration {
  did: string;
  name: string;
  knot: string;
  knotDid?: string;
  defaultBranch?: string;
  collaborators?: string[];
  project?: Project;
}

export interface SpindleIdentity {
  hostname: string;
  did: string;
  publicKeyMultibase: string;
  publicKeyJwk?: JsonWebKey;
}

export interface SpindleDeps {
  db: SqlDatabase;
  config: LoadedConfig;
  logStreamHub?: LogStreamHub;
  logStreamUpgrade?: LogStreamUpgradeHandler;
  resolveDidKeys?: DidKeyResolver;
  fetchImpl?: typeof fetch;
  identity?: SpindleIdentity;
  adminDids?: readonly string[];
  getRepo?: (repoDid: string, repoName: string) => Promise<SpindleRepoRegistration | null>;
  onRepoDeclared?: (params: {
    declaration: SpindleDeclareRepo;
    project: Project;
    callerDid: string;
  }) => Promise<void>;
  onPipelineRequested?: (params: {
    evaluation: Evaluation;
    created: boolean;
    project: Project;
    event?: SpindleNotifyEvent;
    repo: { did: string; name: string; knot?: string };
    callerDid: string;
  }) => Promise<void>;
  onCatchupSync?: () => Promise<void>;
  onCatchupError?: (error: unknown) => void;
  onRetry?: (params: {
    originalEvaluation: Evaluation;
    project: Project;
    jobId?: string;
    callerDid: string;
  }) => Promise<{ evaluation: Evaluation; created: boolean }>;
  onCancel?: (params: {
    evaluation: Evaluation;
    project: Project;
    cancelledBuildIds: string[];
    activeAttempts?: Array<{ buildId: string; providerId: string; externalRunId: string }>;
    reason?: string;
    callerDid: string;
  }) => Promise<void>;
  onApprove?: (params: {
    evaluation: Evaluation;
    project: Project;
    approved: boolean;
    comment?: string;
    callerDid: string;
  }) => Promise<void>;
  nowSec?: () => number;
}

interface EvaluationLookupRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  status: Evaluation["status"];
  trust_tier: Evaluation["trustTier"];
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
}

interface ProjectLookupRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  forge: Project["forge"];
  repo_url: string;
  default_branch: string;
  visibility: Project["visibility"];
  enabled: number;
  knot_did: string | null;
  created_at: number;
  updated_at: number;
}

const maxSpindleJsonBytes = 256 * 1024;
const maxVisibilityScanPages = 5;

const defaultQueryLimit = 20;
const maxQueryLimit = 100;
const maxCommitsFilter = 50;
const maxWorkflowFilters = 25;
const maxInClauseParams = 80;
const maxTotalBackfillChunks = 500;
const maxTotalBackfillBytes = 2 * 1024 * 1024;

interface LogChunkJoinRow {
  id: number;
  build_id: string;
  attempt_id: string | null;
  stream: "stdout" | "stderr" | "system";
  encoding: string;
  payload: Uint8Array | ArrayBuffer;
  byte_length: number;
  created_at: number;
}

function mapChunkRow(row: LogChunkJoinRow): LogChunkRecord {
  return {
    id: row.id,
    buildId: row.build_id,
    attemptId: row.attempt_id,
    stream: row.stream,
    encoding: row.encoding,
    payload: row.payload instanceof Uint8Array ? row.payload : new Uint8Array(row.payload),
    byteLength: row.byte_length,
    createdAt: row.created_at,
  };
}

interface EvalBindingQueryRow {
  id: string;
  evaluation_id: string;
  platform: "github" | "tangled";
  repo_full_name: string | null;
  installation_id: string | null;
  check_suite_id: string | null;
  workflow_run_id: string | null;
  pr_number: number | null;
  repo_did: string | null;
  repo_name: string | null;
  pipeline_id: string | null;
  pull_rkey: string | null;
  external_ref: string | null;
  created_at: number;
}

async function listEvalBindingsBatch(
  db: SqlDatabase,
  evaluationIds: readonly string[],
): Promise<Map<string, EvalBinding[]>> {
  const result = new Map<string, EvalBinding[]>();
  for (let offset = 0; offset < evaluationIds.length; offset += maxInClauseParams) {
    const batchIds = evaluationIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batchIds.map(() => "?").join(", ");
    const rows = await db.all<EvalBindingQueryRow>(
      `SELECT * FROM eval_bindings WHERE evaluation_id IN (${placeholders}) ORDER BY created_at ASC`,
      batchIds,
    );
    for (const row of rows) {
      const binding: EvalBinding =
        row.platform === "github"
          ? {
              id: row.id,
              evaluationId: row.evaluation_id,
              platform: "github",
              repoFullName: row.repo_full_name,
              installationId: row.installation_id,
              checkSuiteId: row.check_suite_id,
              workflowRunId: row.workflow_run_id,
              prNumber: row.pr_number,
              externalRef: row.external_ref,
              createdAt: row.created_at,
            }
          : {
              id: row.id,
              evaluationId: row.evaluation_id,
              platform: "tangled",
              repoDid: row.repo_did,
              repoName: row.repo_name,
              pipelineId: row.pipeline_id,
              pullRkey: row.pull_rkey,
              externalRef: row.external_ref,
              createdAt: row.created_at,
            };
      const existing = result.get(row.evaluation_id) ?? [];
      existing.push(binding);
      result.set(row.evaluation_id, existing);
    }
  }
  return result;
}

async function loadActiveCancellationTargets(
  db: SqlDatabase,
  evaluationId: string,
): Promise<{
  cancelledBuildIds: string[];
  activeAttempts: Array<{ buildId: string; providerId: string; externalRunId: string }>;
}> {
  const [buildRows, attemptRows] = await Promise.all([
    db.all<{ id: string }>(
      "SELECT id FROM builds WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running')",
      [evaluationId],
    ),
    db.all<{ build_id: string; provider_id: string; external_run_id: string }>(
      `SELECT a.build_id, a.provider_id, a.external_run_id
       FROM attempts a
       JOIN builds b ON b.id = a.build_id
       WHERE b.evaluation_id = ?
         AND b.status IN ('blocked', 'queued', 'running')
         AND a.status IN ('dispatched', 'running')
         AND a.provider_id IS NOT NULL
         AND a.external_run_id IS NOT NULL
       ORDER BY a.attempt_no DESC`,
      [evaluationId],
    ),
  ]);
  const seenBuilds = new Set<string>();
  const activeAttempts: Array<{ buildId: string; providerId: string; externalRunId: string }> = [];
  for (const row of attemptRows) {
    if (seenBuilds.has(row.build_id)) {
      continue;
    }
    seenBuilds.add(row.build_id);
    activeAttempts.push({
      buildId: row.build_id,
      providerId: row.provider_id,
      externalRunId: row.external_run_id,
    });
  }
  return {
    cancelledBuildIds: buildRows.map((row) => row.id),
    activeAttempts,
  };
}

async function cancelActivePipelineRecords(
  db: SqlDatabase,
  evaluationId: string,
  now: number,
): Promise<void> {
  await db.batch([
    {
      sql: "UPDATE evaluations SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status IN ('pending', 'running')",
      params: [now, evaluationId],
    },
    {
      sql: "UPDATE attempts SET status = 'cancelled', finished_at = COALESCE(finished_at, ?) WHERE status IN ('dispatched', 'running') AND build_id IN (SELECT id FROM builds WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running'))",
      params: [now, evaluationId],
    },
    {
      sql: "UPDATE builds SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE evaluation_id = ? AND status IN ('blocked', 'queued', 'running')",
      params: [now, now, evaluationId],
    },
  ]);
}

function mapEvaluationRow(row: EvaluationLookupRow): Evaluation {
  return {
    id: row.id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    commitSha: row.commit_sha,
    runSeq: row.run_seq,
    gitRef: row.git_ref,
    flakeRef: row.flake_ref,
    status: row.status,
    trustTier: row.trust_tier,
    evalError: row.eval_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function mapProjectRow(row: ProjectLookupRow): Project {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    description: row.description,
    forge: row.forge,
    repoUrl: row.repo_url,
    defaultBranch: row.default_branch,
    visibility: row.visibility,
    enabled: row.enabled === 1,
    knotDid: row.knot_did,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function extractKnotFromRepoUrl(repoUrl: string): string | null {
  try {
    return new URL(repoUrl).host;
  } catch {
    return null;
  }
}

function deriveKnotRepoUrl(knot: string, repoDid: string, repoName: string): string {
  if (knot.startsWith("https://") || knot.startsWith("http://")) {
    const trimmed = knot.endsWith("/") ? knot.slice(0, -1) : knot;
    return `${trimmed}/${repoDid}/${repoName}`;
  }
  const host = knot.startsWith("did:web:") ? knot.slice("did:web:".length) : knot;
  return `https://${host}/${repoDid}/${repoName}`;
}

function encodePipelineCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

function decodePipelineCursor(raw: string): { createdAt: number; id: string } | null {
  const colonIndex = raw.indexOf(":");
  if (colonIndex <= 0 || colonIndex === raw.length - 1) {
    return null;
  }
  const timestamp = Number(raw.slice(0, colonIndex));
  const id = raw.slice(colonIndex + 1);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || id.length === 0) {
    return null;
  }
  return { createdAt: timestamp, id };
}

function collectMultiParam(single: string | undefined, repeated: string[] | undefined): string[] {
  const values: string[] = [];
  if (repeated && repeated.length > 0) {
    for (const item of repeated) {
      for (const part of item.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          values.push(trimmed);
        }
      }
    }
    return values;
  }
  if (single) {
    for (const part of single.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        values.push(trimmed);
      }
    }
  }
  return values;
}

function buildTriggerSqlCondition(triggers: readonly string[]): string | null {
  if (triggers.length === 0) {
    return null;
  }
  const pullCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.pull_rkey IS NOT NULL OR b.pr_number IS NOT NULL))";
  const manualCond =
    "EXISTS (SELECT 1 FROM eval_bindings b WHERE b.evaluation_id = e.id AND (b.external_ref = 'manual' OR b.external_ref LIKE 'manual:%'))";
  const tagCond = "(e.git_ref IS NOT NULL AND e.git_ref LIKE 'refs/tags/%')";
  const pushCond = `(NOT ${pullCond} AND NOT ${manualCond} AND NOT ${tagCond})`;
  const parts: string[] = [];
  for (const trigger of triggers) {
    if (trigger === "pull_request") {
      parts.push(pullCond);
    } else if (trigger === "manual" || trigger === "workflow_dispatch") {
      parts.push(manualCond);
    } else if (trigger === "tag") {
      parts.push(tagCond);
    } else if (trigger === "push") {
      parts.push(pushCond);
    }
  }
  // An unrecognized trigger filter matches no pipelines
  return parts.length > 0 ? `(${parts.join(" OR ")})` : "0 = 1";
}

async function resolveSpindleIdentity(
  config: LoadedConfig,
  explicit?: SpindleIdentity,
): Promise<SpindleIdentity | null> {
  if (explicit) {
    return explicit;
  }
  const hostname = config.spindle.hostname;
  const rawPrivateKey = config.spindle.privateKeyJwk;
  if (!hostname || !rawPrivateKey) {
    return null;
  }
  const privateJwk = JSON.parse(rawPrivateKey) as JsonWebKey;
  const publicJwk: JsonWebKey = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  };
  await importEs256PrivateKey(privateJwk);
  const identity = await exportP256PublicKeyIdentity(publicJwk);
  return {
    hostname,
    did: config.spindle.did ?? `did:web:${hostname}`,
    publicKeyMultibase: identity.publicKeyMultibase,
    publicKeyJwk: identity.jwk,
  };
}

async function findEvaluationWithProject(
  db: SqlDatabase,
  pipelineId: string,
): Promise<{ evaluation: Evaluation; project: Project } | null> {
  const evalRow = await db.first<EvaluationLookupRow>("SELECT * FROM evaluations WHERE id = ?", [
    pipelineId,
  ]);
  if (!evalRow) {
    return null;
  }
  const projectRow = await db.first<ProjectLookupRow>("SELECT * FROM projects WHERE id = ?", [
    evalRow.project_id,
  ]);
  if (!projectRow) {
    return null;
  }
  return { evaluation: mapEvaluationRow(evalRow), project: mapProjectRow(projectRow) };
}

async function parseJsonBody<T>(
  request: Request,
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
): Promise<
  { ok: true; data: T } | { ok: false; status: 400 | 413; error: string; message: string }
> {
  const bodyResult = await readBoundedJsonBody(request, maxSpindleJsonBytes);
  if (!bodyResult.ok) {
    return {
      ok: false,
      status: bodyResult.status,
      error: bodyResult.status === 413 ? "PayloadTooLarge" : "InvalidJson",
      message: bodyResult.error,
    };
  }
  const parsed = v.safeParse(schema, bodyResult.value);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: "InvalidRequest",
      message: parsed.issues[0]?.message ?? "Request validation failed",
    };
  }
  return { ok: true, data: parsed.output };
}

export function createSpindleRoutes(deps: SpindleDeps): Hono {
  const app = new Hono();
  const resolveDidKeys =
    deps.resolveDidKeys ??
    createDidResolver({
      plcDirectoryUrl: deps.config.spindle.plcDirectoryUrl,
      fetchImpl: deps.fetchImpl,
    });
  const declaredRepos = new Map<string, SpindleRepoRegistration>();
  let cachedIdentity: Promise<SpindleIdentity | null> | null = null;

  const getIdentity = (): Promise<SpindleIdentity | null> => {
    if (!cachedIdentity) {
      cachedIdentity = resolveSpindleIdentity(deps.config, deps.identity);
    }
    return cachedIdentity;
  };

  const getExpectedAudience = (): string | null => {
    if (deps.identity) {
      return deps.identity.did;
    }
    if (deps.config.spindle.did) {
      return deps.config.spindle.did;
    }
    if (deps.config.spindle.hostname) {
      return `did:web:${deps.config.spindle.hostname}`;
    }
    return null;
  };

  const resolveRepoRegistration = async (
    repoDid: string,
    repoName: string,
  ): Promise<SpindleRepoRegistration | null> => {
    const slug = buildTangledProjectSlug(repoDid, repoName);
    if (deps.getRepo) {
      const provided = await deps.getRepo(repoDid, repoName);
      if (provided) {
        return provided;
      }
    }
    const cached = declaredRepos.get(slug);
    if (cached) {
      return cached;
    }
    const project = await getProjectBySlug(deps.db, slug);
    if (!project) {
      return null;
    }
    const knot = extractKnotFromRepoUrl(project.repoUrl);
    if (!knot) {
      return null;
    }
    return {
      did: repoDid,
      name: repoName,
      knot: project.knotDid ?? knot,
      knotDid: project.knotDid ?? normalizeKnotDid(knot),
      defaultBranch: project.defaultBranch,
      project,
    };
  };

  const authenticate = async (authorizationHeader: string | undefined, expectedLxm: string) => {
    const audience = getExpectedAudience();
    if (!audience) {
      return {
        ok: false as const,
        status: 503 as const,
        error: "SpindleNotConfigured",
        message: "Spindle DID identity is not configured",
      };
    }
    return verifySpindleServiceAuth({
      authorizationHeader,
      expectedAudience: audience,
      expectedLxm,
      resolveDidKeys,
      nowSec: deps.nowSec?.(),
    });
  };

  const ensureProjectAndJobset = async (
    repo: SpindleRepoRegistration,
    jobsetName: string,
    branch: string | null,
  ): Promise<{ project: Project; jobsetId: string }> => {
    const slug = buildTangledProjectSlug(repo.did, repo.name);
    const project =
      repo.project ??
      (await getProjectBySlug(deps.db, slug)) ??
      (await upsertProject(deps.db, {
        slug,
        displayName: repo.name,
        forge: "tangled",
        repoUrl: deriveKnotRepoUrl(repo.knot, repo.did, repo.name),
        defaultBranch: repo.defaultBranch ?? "main",
      }));
    const jobset = await upsertJobset(deps.db, {
      projectId: project.id,
      name: jobsetName,
      branch: branch ?? project.defaultBranch,
    });
    return { project, jobsetId: jobset.id };
  };

  app.get("/.well-known/did.json", async (c) => {
    const identity = await getIdentity();
    if (!identity) {
      return c.json(
        { error: "SpindleNotConfigured", message: "Spindle DID identity is not configured" },
        404,
      );
    }
    return c.json(
      buildDidWebDocument({
        hostname: identity.hostname,
        publicKeyMultibase: identity.publicKeyMultibase,
        publicKeyJwk: identity.publicKeyJwk,
        serviceEndpoint: deps.config.publicBaseUrl,
      }),
    );
  });

  const healthHandler = (c: { json: (data: unknown) => Response }) =>
    c.json({
      status: "ok",
      service: "unici-spindle",
      did: getExpectedAudience(),
    });

  app.get("/_health", healthHandler);
  app.get("/xrpc/_health", healthHandler);

  app.post("/xrpc/org.tangled.event.notifyEvent", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.event.notifyEvent");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleNotifyEventSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const event = body.data;
    const repoDid = event.repo?.did ?? event.did;
    const repoName = event.repo?.name;
    if (!repoName) {
      return c.json({ error: "InvalidRequest", message: "Event must include repo.name" }, 400);
    }
    const repo = await resolveRepoRegistration(repoDid, repoName);
    if (!repo) {
      return c.json(
        { error: "RepoNotFound", message: `Repository ${repoDid}/${repoName} is not registered` },
        404,
      );
    }

    if (event.kind === "manual" || event.kind === "workflow_dispatch") {
      const allowed = isCallerAuthorizedForRepo({
        callerDid: auth.did,
        repoDid: repo.did,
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
    } else {
      const expectedKnotDid = repo.knotDid ?? normalizeKnotDid(repo.knot);
      if (auth.did !== expectedKnotDid) {
        return c.json(
          {
            error: "Forbidden",
            message: `Event issuer ${auth.did} does not match configured knot DID ${expectedKnotDid}`,
          },
          403,
        );
      }
    }

    const commitSha = event.rev ?? event.rkey;
    if (!commitSha) {
      return c.json(
        {
          error: "InvalidRequest",
          message: "Event must include rev or rkey to identify the commit",
        },
        400,
      );
    }
    const { project, jobsetId } = await ensureProjectAndJobset(
      repo,
      event.pullRkey ? `pull-${event.pullRkey}` : "default",
      event.ref ?? null,
    );
    const { evaluation, created } = await findOrCreateEvaluation(deps.db, {
      projectId: project.id,
      jobsetId,
      commitSha,
      gitRef: event.ref ?? null,
      trustTier:
        event.kind === "pull_request" || event.pullRkey ? "ephemeral_sandboxed" : "trusted_only",
    });
    const externalRef =
      event.kind === "manual" || event.kind === "workflow_dispatch"
        ? `manual:${auth.did}`
        : `${event.kind}:${event.rkey ?? commitSha}`;
    await addEvalBinding(deps.db, {
      evaluationId: evaluation.id,
      platform: "tangled",
      repoDid: repo.did,
      repoName: repo.name,
      pipelineId: evaluation.id,
      pullRkey: event.pullRkey ?? null,
      externalRef,
    });
    await deps.onPipelineRequested?.({
      evaluation,
      created,
      project,
      event,
      repo: { did: repo.did, name: repo.name, knot: repo.knot },
      callerDid: auth.did,
    });
    return c.json({
      evaluationId: evaluation.id,
      pipelineId: evaluation.id,
      created,
      deduplicated: !created,
      status: evaluation.status,
    });
  });

  app.post("/xrpc/org.tangled.ci.declareRepo", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.declareRepo");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleDeclareRepoSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const declaration = body.data;
    const validKnot = validateKnotHostOrDid(declaration.knot);
    if (!validKnot) {
      return c.json(
        { error: "InvalidRequest", message: "Field 'knot' must be a valid https host or DID" },
        400,
      );
    }
    const isAdmin = deps.adminDids?.includes(auth.did) ?? false;
    if (auth.did !== declaration.did && !isAdmin) {
      return c.json({ error: "Forbidden", message: "Only repository owner may declare repo" }, 403);
    }
    if (
      !isAdmin &&
      !isDidAllowedByAdmission({
        did: auth.did,
        admission: deps.config.spindle.admission,
        allowedDids: deps.config.spindle.allowedDids,
      })
    ) {
      return c.json({ error: "Forbidden", message: "DID is not admitted on this spindle" }, 403);
    }

    const slug = buildTangledProjectSlug(declaration.did, declaration.name);
    const knotDid = normalizeKnotDid(validKnot);
    const project = await upsertProject(deps.db, {
      slug,
      displayName: declaration.name,
      forge: "tangled",
      repoUrl: deriveKnotRepoUrl(validKnot, declaration.did, declaration.name),
      defaultBranch: declaration.defaultBranch ?? "main",
      knotDid,
    });
    await upsertJobset(deps.db, {
      projectId: project.id,
      name: "default",
      branch: declaration.defaultBranch ?? "main",
    });
    declaredRepos.set(slug, {
      did: declaration.did,
      name: declaration.name,
      knot: validKnot,
      knotDid,
      defaultBranch: declaration.defaultBranch ?? "main",
      project,
    });
    await deps.onRepoDeclared?.({ declaration, project, callerDid: auth.did });
    return c.json({
      ok: true,
      projectId: project.id,
      slug: project.slug,
      did: declaration.did,
      name: declaration.name,
      knot: validKnot,
    });
  });

  app.get("/xrpc/org.tangled.ci.listWorkflowDefinitions", (c) => {
    const repoParam = c.req.query("repo");
    if (repoParam !== undefined && !parseRepoParam(repoParam)) {
      return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
    }
    return c.json({
      workflows: [buildWorkflowDefinition(deps.config.publicBaseUrl)],
    });
  });

  app.get("/xrpc/org.tangled.ci.getWorkflowDefinition", (c) => {
    const requested = c.req.query("workflow") ?? c.req.query("name") ?? c.req.query("path");
    if (!requested) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'workflow' query parameter" },
        400,
      );
    }
    if (requested !== spindleVirtualWorkflowName && requested !== spindleVirtualWorkflowPath) {
      return c.json({ error: "NotFound", message: `Unknown workflow: ${requested}` }, 404);
    }
    return c.json({
      workflow: buildWorkflowDefinition(deps.config.publicBaseUrl),
    });
  });

  app.post("/xrpc/org.tangled.ci.triggerPipeline", async (c) => {
    const auth = await authenticate(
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
    const repo = await resolveRepoRegistration(payload.repo.did, payload.repo.name);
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
      repoDid: repo.did,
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
    const commitSha = payload.rev ?? payload.ref ?? repo.defaultBranch ?? "HEAD";
    const { project, jobsetId } = await ensureProjectAndJobset(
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
      repoDid: repo.did,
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
      repo: { did: repo.did, name: repo.name, knot: repo.knot },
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

  const authorizePrivateProjectRead = async (params: {
    project: Project;
    authorizationHeader: string | undefined;
    lxm: string;
    authenticatedDid?: string;
  }): Promise<
    { ok: true } | { ok: false; status: 401 | 403 | 503; error: string; message: string }
  > => {
    if (params.project.visibility !== "private") {
      return { ok: true };
    }
    let callerDid = params.authenticatedDid;
    if (!callerDid) {
      const auth = await authenticate(params.authorizationHeader, params.lxm);
      if (!auth.ok) {
        return auth;
      }
      callerDid = auth.did;
    }
    const parsedRepo = parseSlugToRepo(params.project.slug);
    const repo = await resolveRepoRegistration(parsedRepo.did, parsedRepo.name);
    const allowed = isCallerAuthorizedForRepo({
      callerDid,
      repoDid: parsedRepo.did,
      collaborators: repo?.collaborators,
      adminDids: deps.adminDids,
      admission: deps.config.spindle.admission,
      allowedDids: deps.config.spindle.allowedDids,
    });
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden",
        message: "Caller is not authorized to read this private repository",
      };
    }
    return { ok: true };
  };

  app.get("/xrpc/org.tangled.ci.queryPipelines", async (c) => {
    if (deps.onCatchupSync) {
      try {
        await deps.onCatchupSync();
      } catch (error) {
        deps.onCatchupError?.(error);
      }
    }

    const authorizationHeader = c.req.header("authorization");
    let authenticatedDid: string | undefined;
    const repoParam = c.req.query("repo");
    let projectFilterId: string | null = null;
    if (repoParam !== undefined) {
      const parsedRepo = parseRepoParam(repoParam);
      if (!parsedRepo) {
        return c.json({ error: "InvalidRequest", message: "Invalid 'repo' parameter" }, 400);
      }
      const project = await getProjectBySlug(
        deps.db,
        buildTangledProjectSlug(parsedRepo.did, parsedRepo.name),
      );
      if (!project) {
        return c.json({ pipelines: [] });
      }
      const access = await authorizePrivateProjectRead({
        project,
        authorizationHeader,
        lxm: "org.tangled.ci.queryPipelines",
      });
      if (!access.ok) {
        return c.json({ error: access.error, message: access.message }, access.status);
      }
      projectFilterId = project.id;
    } else if (authorizationHeader) {
      const auth = await authenticate(authorizationHeader, "org.tangled.ci.queryPipelines");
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
    let cursorFilter: { createdAt: number; id: string } | null = null;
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

    const baseConditions: string[] = [];
    const baseParams: Array<string | number> = [];
    if (projectFilterId !== null) {
      baseConditions.push("e.project_id = ?");
      baseParams.push(projectFilterId);
    } else if (!authenticatedDid) {
      baseConditions.push("p.visibility = 'public'");
    }
    if (commits.length > 0) {
      baseConditions.push(`e.commit_sha IN (${commits.map(() => "?").join(", ")})`);
      baseParams.push(...commits);
    }
    const triggerCondition = buildTriggerSqlCondition(triggers);
    if (triggerCondition !== null) {
      baseConditions.push(triggerCondition);
    }

    type PipelineQueryRow = EvaluationLookupRow & {
      project_slug: string;
      repo_url: string;
      visibility: Project["visibility"];
    };
    const fetchPage = async (cursor: { createdAt: number; id: string } | null) => {
      const conditions = [...baseConditions];
      const params = [...baseParams];
      if (cursor !== null) {
        conditions.push("(e.created_at < ? OR (e.created_at = ? AND e.id < ?))");
        params.push(cursor.createdAt, cursor.createdAt, cursor.id);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      return deps.db.all<PipelineQueryRow>(
        `SELECT e.*, p.slug AS project_slug, p.repo_url AS repo_url, p.visibility AS visibility
         FROM evaluations e
         JOIN projects p ON p.id = e.project_id
         ${whereClause}
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT ?`,
        [...params, limit + 1],
      );
    };

    const visibleRows: PipelineQueryRow[] = [];
    let hasMore = false;
    let nextCursor: string | undefined;
    if (projectFilterId === null && authenticatedDid) {
      const authCache = new Map<string, boolean>();
      let scanCursor = cursorFilter;
      let exhausted = false;
      for (let page = 0; page < maxVisibilityScanPages; page += 1) {
        const rows = await fetchPage(scanCursor);
        if (rows.length === 0) {
          exhausted = true;
          break;
        }
        const rawHasMore = rows.length > limit;
        for (const row of rows) {
          if (row.visibility === "private") {
            let allowed = authCache.get(row.project_slug);
            if (allowed === undefined) {
              const parsedRepo = parseSlugToRepo(row.project_slug);
              const cachedRepo = declaredRepos.get(row.project_slug);
              const collaborators = deps.getRepo
                ? ((await deps.getRepo(parsedRepo.did, parsedRepo.name))?.collaborators ??
                  cachedRepo?.collaborators)
                : cachedRepo?.collaborators;
              allowed = isCallerAuthorizedForRepo({
                callerDid: authenticatedDid,
                repoDid: parsedRepo.did,
                collaborators,
                adminDids: deps.adminDids,
                admission: deps.config.spindle.admission,
                allowedDids: deps.config.spindle.allowedDids,
              });
              authCache.set(row.project_slug, allowed);
            }
            if (!allowed) {
              continue;
            }
          }
          visibleRows.push(row);
          if (visibleRows.length > limit) {
            break;
          }
        }
        if (visibleRows.length > limit) {
          hasMore = true;
          break;
        }
        if (!rawHasMore) {
          exhausted = true;
          break;
        }
        const lastScannedRow = rows[rows.length - 1]!;
        scanCursor = { createdAt: lastScannedRow.created_at, id: lastScannedRow.id };
      }
      if (!hasMore && !exhausted && scanCursor !== null) {
        hasMore = true;
        nextCursor = encodePipelineCursor(scanCursor.createdAt, scanCursor.id);
      }
    } else {
      const rows = await fetchPage(cursorFilter);
      visibleRows.push(...rows);
      hasMore = visibleRows.length > limit;
    }

    const pageRows = visibleRows.length > limit ? visibleRows.slice(0, limit) : visibleRows;
    const bindingsByEval = await listEvalBindingsBatch(
      deps.db,
      pageRows.map((row) => row.id),
    );
    const pipelines = pageRows.map((row) => {
      const evaluation = mapEvaluationRow(row);
      const knot = extractKnotFromRepoUrl(row.repo_url) ?? undefined;
      return mapEvaluationToPipelineSummary({
        evaluation,
        projectSlug: row.project_slug,
        bindings: bindingsByEval.get(evaluation.id) ?? [],
        knot,
      });
    });
    const lastRow = pageRows[pageRows.length - 1];
    const finalCursor =
      nextCursor ??
      (hasMore && lastRow ? encodePipelineCursor(lastRow.created_at, lastRow.id) : undefined);

    return c.json({
      pipelines,
      ...(finalCursor !== undefined ? { cursor: finalCursor } : {}),
    });
  });

  app.get("/xrpc/org.tangled.ci.getPipeline", async (c) => {
    const pipelineId = c.req.query("pipeline") ?? c.req.query("id");
    if (!pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Missing 'pipeline' query parameter" },
        400,
      );
    }
    const found = await findEvaluationWithProject(deps.db, pipelineId);
    if (!found) {
      return c.json({ error: "NotFound", message: `Pipeline not found: ${pipelineId}` }, 404);
    }
    const access = await authorizePrivateProjectRead({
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
    const knot = extractKnotFromRepoUrl(found.project.repoUrl) ?? undefined;
    const mappedJobs = mapBuildsToSpindleJobs({
      evaluationId: found.evaluation.id,
      builds,
      publicBaseUrl: deps.config.publicBaseUrl,
    });
    return c.json({
      pipeline: mapEvaluationToPipelineSummary({
        evaluation: found.evaluation,
        projectSlug: found.project.slug,
        bindings,
        knot,
      }),
      ...mappedJobs,
    });
  });

  app.post("/xrpc/org.tangled.ci.retryPipeline", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.retryPipeline");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleRetryPipelineSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const found = await findEvaluationWithProject(deps.db, body.data.pipelineId);
    if (!found) {
      return c.json(
        { error: "NotFound", message: `Pipeline not found: ${body.data.pipelineId}` },
        404,
      );
    }
    const parsedRepo = parseSlugToRepo(found.project.slug);
    const repo = await resolveRepoRegistration(parsedRepo.did, parsedRepo.name);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: parsedRepo.did,
      collaborators: repo?.collaborators,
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
    const retried = deps.onRetry
      ? await deps.onRetry({
          originalEvaluation: found.evaluation,
          project: found.project,
          jobId: body.data.jobId,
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
      repoDid: parsedRepo.did,
      repoName: parsedRepo.name,
      pipelineId: retried.evaluation.id,
      externalRef: `retry:${found.evaluation.id}`,
    });
    const bindings = await listEvalBindings(deps.db, retried.evaluation.id);
    const knot = extractKnotFromRepoUrl(found.project.repoUrl) ?? undefined;
    return c.json({
      pipeline: mapEvaluationToPipelineSummary({
        evaluation: retried.evaluation,
        projectSlug: found.project.slug,
        bindings,
        knot,
      }),
      created: retried.created,
    });
  });

  app.post("/xrpc/org.tangled.ci.cancelPipeline", async (c) => {
    const auth = await authenticate(c.req.header("authorization"), "org.tangled.ci.cancelPipeline");
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleCancelPipelineSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const found = await findEvaluationWithProject(deps.db, body.data.pipelineId);
    if (!found) {
      return c.json(
        { error: "NotFound", message: `Pipeline not found: ${body.data.pipelineId}` },
        404,
      );
    }
    const parsedRepo = parseSlugToRepo(found.project.slug);
    const repo = await resolveRepoRegistration(parsedRepo.did, parsedRepo.name);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: parsedRepo.did,
      collaborators: repo?.collaborators,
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
    const auth = await authenticate(
      c.req.header("authorization"),
      "org.tangled.ci.approvePipeline",
    );
    if (!auth.ok) {
      return c.json({ error: auth.error, message: auth.message }, auth.status);
    }
    const body = await parseJsonBody(c.req.raw, spindleApprovePipelineSchema);
    if (!body.ok) {
      return c.json({ error: body.error, message: body.message }, body.status);
    }
    const found = await findEvaluationWithProject(deps.db, body.data.pipelineId);
    if (!found) {
      return c.json(
        { error: "NotFound", message: `Pipeline not found: ${body.data.pipelineId}` },
        404,
      );
    }
    const parsedRepo = parseSlugToRepo(found.project.slug);
    const allowed = isCallerAuthorizedForRepo({
      callerDid: auth.did,
      repoDid: parsedRepo.did,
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
    if (!body.data.approved) {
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
      approved: body.data.approved,
      comment: body.data.comment,
      callerDid: auth.did,
    });
    return c.json({
      ok: true,
      pipelineId: found.evaluation.id,
      approved: body.data.approved,
    });
  });

  app.get("/xrpc/org.tangled.ci.subscribePipelineLogs", async (c) => {
    const repoParam = c.req.query("repo");
    const pipelineId = c.req.query("pipeline");
    if (!repoParam || !pipelineId) {
      return c.json(
        { error: "InvalidRequest", message: "Query parameters 'repo' and 'pipeline' are required" },
        400,
      );
    }
    const parsedRepo = parseRepoParam(repoParam);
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
    const expectedSlug = buildTangledProjectSlug(parsedRepo.did, parsedRepo.name);
    if (found.project.slug !== expectedSlug) {
      return c.json({ error: "NotFound", message: `Pipeline not found in repo ${repoParam}` }, 404);
    }
    const access = await authorizePrivateProjectRead({
      project: found.project,
      authorizationHeader: c.req.header("authorization"),
      lxm: "org.tangled.ci.subscribePipelineLogs",
    });
    if (!access.ok) {
      return c.json({ error: access.error, message: access.message }, access.status);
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
    const countRow = await deps.db.first<{ total: number }>(
      "SELECT COUNT(*) AS total FROM builds WHERE evaluation_id = ?",
      [found.evaluation.id],
    );
    const totalBuildCount = Number(countRow?.total ?? 0);

    let rows: LogChunkJoinRow[];
    if (workflowFilters.length === 0) {
      rows = await deps.db.all<LogChunkJoinRow>(
        `SELECT l.* FROM log_chunks l
         JOIN builds b ON b.id = l.build_id
         WHERE b.evaluation_id = ? AND l.id > ?
         ORDER BY l.id ASC LIMIT ?`,
        [found.evaluation.id, afterId, maxTotalBackfillChunks],
      );
    } else {
      // Single globally limited join keeps D1 reads and bound params bounded regardless of build count
      const placeholders = workflowFilters.map(() => "?").join(", ");
      rows = await deps.db.all<LogChunkJoinRow>(
        `SELECT l.* FROM log_chunks l
         JOIN builds b ON b.id = l.build_id
         WHERE b.evaluation_id = ?
           AND l.id > ?
           AND (
             b.attr_path IN (${placeholders})
             OR b.system IN (${placeholders})
             OR b.id IN (${placeholders})
           )
         ORDER BY l.id ASC LIMIT ?`,
        [
          found.evaluation.id,
          afterId,
          ...workflowFilters,
          ...workflowFilters,
          ...workflowFilters,
          maxTotalBackfillChunks,
        ],
      );
    }

    const chunks: LogChunkRecord[] = [];
    let backfillBytes = 0;
    for (const row of rows) {
      const record = mapChunkRow(row);
      if (chunks.length > 0 && backfillBytes + record.byteLength > maxTotalBackfillBytes) {
        break;
      }
      chunks.push(record);
      backfillBytes += record.byteLength;
    }

    const isTerminal = isTerminalEvaluationStatus(found.evaluation.status);
    const backfillFrames = buildLogBackfillFrames({
      evaluationId: found.evaluation.id,
      totalBuildCount,
      chunks,
      publicBaseUrl: deps.config.publicBaseUrl,
      isTerminal,
    });

    return deps.logStreamUpgrade({
      request: c.req.raw,
      channelKey: buildPipelineChannelKey(found.evaluation.id),
      evaluationId: found.evaluation.id,
      backfillFrames,
      isTerminal,
    });
  });

  return app;
}
