import * as v from "valibot";
import { readBoundedJsonBody } from "@unici/shared";
import type {
  EvalBinding,
  Evaluation,
  Project,
  SpindleDeclareRepo,
  SpindleNotifyEvent,
} from "@unici/shared";
import type { LoadedConfig } from "../../config/config.ts";
import { exportP256PublicKeyIdentity, importEs256PrivateKey } from "../../crypto/jwt.ts";
import type { SqlDatabase } from "../../db/database.ts";
import {
  getProjectByRepoDid,
  getProjectBySlug,
  upsertJobset,
  upsertProject,
} from "../../db/repository.ts";
import type { LogStreamHub, LogStreamUpgradeHandler } from "../../do/log-stream.ts";
import type { HydratedGitHubActionsJob } from "../github-actions-logs.ts";
import {
  createDidResolver,
  isCallerAuthorizedForRepo,
  normalizeKnotDid,
  verifySpindleServiceAuth,
  type DidKeyResolver,
} from "./auth.ts";
import {
  parseRepoIdentifier,
  resolveRepoFromManifest,
  type ParsedRepoIdentifier,
} from "./manifest.ts";
import { buildTangledProjectSlug, parseSlugToRepo, type WorkflowBuildItem } from "./mapping.ts";

export interface SpindleRepoRegistration {
  did: string;
  name: string;
  knot: string;
  knotDid?: string;
  ownerDid?: string;
  repoAdmitted?: boolean;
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
  scheduleBackground?: (promise: Promise<unknown>) => void;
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
  hydrateGitHubJob?: (params: {
    evaluationId: string;
    project: Project;
    bindings: readonly EvalBinding[];
    build: WorkflowBuildItem;
  }) => Promise<HydratedGitHubActionsJob | null>;
  onRetry?: (params: {
    originalEvaluation: Evaluation;
    project: Project;
    jobId?: string;
    workflows?: readonly string[];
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

export interface ResolvedRepo {
  repoDid: string;
  ownerDid: string | undefined;
  name: string;
  knot: string | undefined;
  knotDid: string | null;
  repoAdmitted: boolean;
  defaultBranch: string;
  collaborators?: string[];
  project?: Project;
}

const maxSpindleJsonBytes = 256 * 1024;
const maxOwnerCacheEntries = 512;

export const spindleCorsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
};

export function createCorsMiddleware() {
  return async (
    c: {
      req: { method: string };
      res: Response;
      header: (name: string, value: string) => void;
    },
    next: () => Promise<void>,
  ): Promise<Response | void> => {
    if (c.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: spindleCorsHeaders });
    }
    await next();
    // WebSocket 101 upgrades have immutable headers in workerd
    if (c.res.status === 101) {
      return;
    }
    for (const [headerName, headerValue] of Object.entries(spindleCorsHeaders)) {
      c.header(headerName, headerValue);
    }
  };
}

export function extractKnotFromRepoUrl(repoUrl: string): string | null {
  try {
    return new URL(repoUrl).host;
  } catch {
    return null;
  }
}

export function deriveKnotRepoUrl(knot: string, repoDid: string, repoName: string): string {
  if (knot.startsWith("https://") || knot.startsWith("http://")) {
    const trimmed = knot.endsWith("/") ? knot.slice(0, -1) : knot;
    return `${trimmed}/${repoDid}/${repoName}`;
  }
  const host = knot.startsWith("did:web:") ? knot.slice("did:web:".length) : knot;
  return `https://${host}/${repoDid}/${repoName}`;
}

export function collectMultiParam(
  single: string | undefined,
  repeated: string[] | undefined,
): string[] {
  const values: string[] = [];
  const source = repeated && repeated.length > 0 ? repeated : single ? [single] : [];
  for (const item of source) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        values.push(trimmed);
      }
    }
  }
  return values;
}

export function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function readNestedString(
  record: Record<string, unknown>,
  parentKey: string,
  childKey: string,
): string | undefined {
  const parent = record[parentKey];
  if (typeof parent !== "object" || parent === null || Array.isArray(parent)) {
    return undefined;
  }
  return readOptionalString(parent as Record<string, unknown>, childKey);
}

export function repoMatchesProject(parsed: ParsedRepoIdentifier, project: Project): boolean {
  if (parsed.kind === "bare") {
    if (project.repoDid === parsed.did) {
      return true;
    }
    return project.forge === "tangled" && parseSlugToRepo(project.slug).did === parsed.did;
  }
  if (project.slug === buildTangledProjectSlug(parsed.did, parsed.name)) {
    return true;
  }
  return project.repoDid === parsed.did && parseSlugToRepo(project.slug).name === parsed.name;
}

function hasMixedKeys(
  rawValue: unknown,
  tangledKeys: readonly string[],
  legacyKeys: readonly string[],
): boolean {
  if (typeof rawValue !== "object" || rawValue === null || Array.isArray(rawValue)) {
    return false;
  }
  const record = rawValue as Record<string, unknown>;
  const hasTangled = tangledKeys.some((key) => record[key] !== undefined);
  const hasLegacy = legacyKeys.some((key) => record[key] !== undefined);
  return hasTangled && hasLegacy;
}

export async function parseJsonBody<T>(
  request: Request,
  schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>,
  mixedCheck?: { tangledKeys: readonly string[]; legacyKeys: readonly string[] },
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
  if (mixedCheck && hasMixedKeys(bodyResult.value, mixedCheck.tangledKeys, mixedCheck.legacyKeys)) {
    return {
      ok: false,
      status: 400,
      error: "InvalidRequest",
      message: "Request must not mix Tangled 1.20+ and legacy payload fields",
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

export function createSpindleContext(deps: SpindleDeps) {
  const resolveDidKeys =
    deps.resolveDidKeys ??
    createDidResolver({
      plcDirectoryUrl: deps.config.spindle.plcDirectoryUrl,
      fetchImpl: deps.fetchImpl,
    });
  const declaredRepos = new Map<string, SpindleRepoRegistration>();
  const ownerDidByRepoDid = new Map<string, string>();
  let cachedIdentity: Promise<SpindleIdentity | null> | null = null;

  const rememberOwnerDid = (repoDid: string, ownerDid: string) => {
    if (ownerDidByRepoDid.size >= maxOwnerCacheEntries) {
      const oldestKey = ownerDidByRepoDid.keys().next().value;
      if (oldestKey !== undefined) {
        ownerDidByRepoDid.delete(oldestKey);
      }
    }
    ownerDidByRepoDid.set(repoDid, ownerDid);
  };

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

  const getSpindleHostname = (): string | null =>
    deps.identity?.hostname ?? deps.config.spindle.hostname ?? null;

  const resolveQualifiedRepo = async (
    repoDid: string,
    repoName: string,
  ): Promise<ResolvedRepo | null> => {
    const slug = buildTangledProjectSlug(repoDid, repoName);
    if (deps.getRepo) {
      const provided = await deps.getRepo(repoDid, repoName);
      if (provided) {
        return {
          repoDid: provided.did,
          ownerDid: provided.ownerDid ?? provided.did,
          name: provided.name,
          knot: provided.knot,
          knotDid: provided.knotDid ?? normalizeKnotDid(provided.knot),
          repoAdmitted: provided.repoAdmitted ?? false,
          defaultBranch: provided.defaultBranch ?? "main",
          collaborators: provided.collaborators,
          project: provided.project,
        };
      }
    }
    const cached = declaredRepos.get(slug);
    if (cached) {
      return {
        repoDid: cached.did,
        ownerDid: cached.ownerDid ?? cached.did,
        name: cached.name,
        knot: cached.knot,
        knotDid: cached.knotDid ?? normalizeKnotDid(cached.knot),
        repoAdmitted: cached.repoAdmitted ?? false,
        defaultBranch: cached.defaultBranch ?? "main",
        collaborators: cached.collaborators,
        project: cached.project,
      };
    }
    const project = await getProjectBySlug(deps.db, slug);
    if (!project) {
      return null;
    }
    const knot = extractKnotFromRepoUrl(project.repoUrl) ?? undefined;
    const knotDid = project.knotDid ?? (knot ? normalizeKnotDid(knot) : null);
    return {
      repoDid: project.repoDid ?? repoDid,
      ownerDid: ownerDidByRepoDid.get(project.repoDid ?? repoDid) ?? repoDid,
      name: repoName,
      knot: project.knotDid ?? knot,
      knotDid,
      repoAdmitted: true,
      defaultBranch: project.defaultBranch,
      project,
    };
  };

  const resolveBareRepoDid = async (repoDid: string): Promise<ResolvedRepo | null> => {
    const existing = await getProjectByRepoDid(deps.db, repoDid);
    if (existing) {
      const parsedSlug = parseSlugToRepo(existing.slug);
      const ownerDid =
        ownerDidByRepoDid.get(repoDid) ??
        (existing.forge === "tangled" ? parsedSlug.did : undefined);
      const knotFromUrl =
        existing.forge === "tangled" ? extractKnotFromRepoUrl(existing.repoUrl) : null;
      const knot = existing.knotDid ?? knotFromUrl ?? undefined;
      const knotDid = existing.knotDid ?? (knotFromUrl ? normalizeKnotDid(knotFromUrl) : null);
      return {
        repoDid,
        ownerDid,
        name: parsedSlug.name,
        knot,
        knotDid,
        repoAdmitted: true,
        defaultBranch: existing.defaultBranch,
        project: existing,
      };
    }
    const manifestResolved = await resolveRepoFromManifest({
      db: deps.db,
      config: deps.config,
      repoDid,
      spindleDid: getExpectedAudience(),
      spindleHostname: getSpindleHostname(),
      adminDids: deps.adminDids,
      fetchImpl: deps.fetchImpl,
    });
    if (!manifestResolved) {
      return null;
    }
    rememberOwnerDid(manifestResolved.repoDid, manifestResolved.ownerDid);
    return {
      repoDid: manifestResolved.repoDid,
      ownerDid: manifestResolved.ownerDid,
      name: manifestResolved.repoName,
      knot: manifestResolved.knotHost ?? undefined,
      knotDid: manifestResolved.knotDid,
      repoAdmitted: true,
      defaultBranch: manifestResolved.project.defaultBranch,
      project: manifestResolved.project,
    };
  };

  const resolveRepoByParam = async (rawRepo: string): Promise<ResolvedRepo | null> => {
    const parsed = parseRepoIdentifier(rawRepo);
    if (!parsed) {
      return null;
    }
    if (parsed.kind === "qualified") {
      return resolveQualifiedRepo(parsed.did, parsed.name);
    }
    return resolveBareRepoDid(parsed.did);
  };

  const resolveRepoForProject = async (project: Project): Promise<ResolvedRepo> => {
    const parsedSlug = parseSlugToRepo(project.slug);
    if (project.forge === "tangled") {
      const resolved = await resolveQualifiedRepo(parsedSlug.did, parsedSlug.name);
      if (resolved) {
        return {
          ...resolved,
          repoDid: project.repoDid ?? resolved.repoDid,
          project: resolved.project ?? project,
        };
      }
    }
    const repoDid = project.repoDid ?? parsedSlug.did;
    const knotFromUrl =
      project.forge === "tangled" ? extractKnotFromRepoUrl(project.repoUrl) : null;
    return {
      repoDid,
      ownerDid:
        ownerDidByRepoDid.get(repoDid) ??
        (project.forge === "tangled" ? parsedSlug.did : undefined),
      name: parsedSlug.name,
      knot: project.knotDid ?? knotFromUrl ?? undefined,
      knotDid: project.knotDid ?? (knotFromUrl ? normalizeKnotDid(knotFromUrl) : null),
      repoAdmitted: true,
      defaultBranch: project.defaultBranch,
      project,
    };
  };

  const authenticate = async (
    authorizationHeader: string | undefined,
    expectedLxm: string,
    explicitToken?: string,
  ) => {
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
      token: explicitToken,
      expectedAudience: audience,
      expectedLxm,
      resolveDidKeys,
      nowSec: deps.nowSec?.(),
    });
  };

  const ensureProjectAndJobset = async (
    repo: ResolvedRepo,
    jobsetName: string,
    branch: string | null,
  ): Promise<{ project: Project; jobsetId: string }> => {
    const slug = buildTangledProjectSlug(repo.ownerDid ?? repo.repoDid, repo.name);
    const repoUrl = repo.knot
      ? deriveKnotRepoUrl(repo.knot, repo.repoDid, repo.name)
      : `https://tangled.org/${repo.repoDid}/${repo.name}`;
    const project =
      repo.project ??
      (await getProjectBySlug(deps.db, slug)) ??
      (await upsertProject(deps.db, {
        slug,
        displayName: repo.name,
        forge: "tangled",
        repoUrl,
        defaultBranch: repo.defaultBranch,
        knotDid: repo.knotDid,
      }));
    const jobset = await upsertJobset(deps.db, {
      projectId: project.id,
      name: jobsetName,
      branch: branch ?? project.defaultBranch,
    });
    return { project, jobsetId: jobset.id };
  };

  const authorizePrivateProjectRead = async (params: {
    project: Project;
    authorizationHeader: string | undefined;
    subprotocolToken?: string | undefined;
    lxm: string;
    authenticatedDid?: string;
  }): Promise<
    { ok: true } | { ok: false; status: 401 | 403 | 404 | 503; error: string; message: string }
  > => {
    if (params.project.visibility !== "private") {
      return { ok: true };
    }
    let callerDid = params.authenticatedDid;
    if (!callerDid) {
      if (!params.authorizationHeader && !params.subprotocolToken) {
        return {
          ok: false,
          status: 404,
          error: "RepoNotFound",
          message: "Repository not found",
        };
      }
      const auth = await authenticate(
        params.authorizationHeader,
        params.lxm,
        params.subprotocolToken,
      );
      if (!auth.ok) {
        return auth;
      }
      callerDid = auth.did;
    }
    const repo = await resolveRepoForProject(params.project);
    const allowed = isCallerAuthorizedForRepo({
      callerDid,
      repoDid: repo.repoDid,
      ownerDid: repo.ownerDid,
      repoAdmitted: repo.repoAdmitted,
      collaborators: repo.collaborators,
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

  return {
    deps,
    declaredRepos,
    ownerDidByRepoDid,
    getIdentity,
    getExpectedAudience,
    resolveQualifiedRepo,
    resolveRepoByParam,
    resolveRepoForProject,
    authenticate,
    ensureProjectAndJobset,
    authorizePrivateProjectRead,
  };
}

export type SpindleContext = ReturnType<typeof createSpindleContext>;
