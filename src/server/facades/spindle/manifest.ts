import * as v from "valibot";
import type { Project, Visibility } from "../../../shared/protocol.ts";
import type { LoadedConfig } from "../../config/config.ts";
import type { SqlDatabase } from "../../db/database.ts";
import {
  bindProjectTangledIdentity,
  getProjectByRepoDid,
  getProjectBySlug,
  upsertProject,
} from "../../db/repository.ts";
import { readBoundedBytes } from "../../http/body.ts";
import { extractRepoFullNameFromUrl, normalizeExternalApiBaseUrl } from "../../http/url.ts";
import { isOwnerAllowed, projectMatchesGitHubRepo } from "../../ingest/github-projects.ts";
import {
  fetchDidDocument,
  isDidAllowedByAdmission,
  normalizeKnotDid,
  validateKnotHostOrDid,
  type DidDocumentService,
} from "./auth.ts";
import { buildTangledProjectSlug, parseRepoParam } from "./mapping.ts";

const maxManifestBytes = 64 * 1024;
const maxKnotBranchesBytes = 64 * 1024;
const externalFetchTimeoutMs = 5_000;
const negativeCacheTtlMs = 30_000;
const maxNegativeCacheEntries = 512;
const textDecoder = new TextDecoder();

const repoManifestValueSchema = v.looseObject({
  $type: v.literal("org.tangled.repo.manifest"),
  spindle: v.optional(v.string()),
  visibility: v.optional(v.string()),
  declaration: v.looseObject({
    owner: v.pipe(v.string(), v.minLength(1)),
    name: v.pipe(v.string(), v.minLength(1)),
  }),
  source: v.optional(
    v.looseObject({
      $type: v.optional(v.string()),
      uri: v.optional(v.string()),
    }),
  ),
});

const getRecordResponseSchema = v.looseObject({
  value: repoManifestValueSchema,
});

const knotBranchesResponseSchema = v.looseObject({
  branches: v.array(
    v.looseObject({
      reference: v.optional(
        v.looseObject({
          name: v.optional(v.string()),
          hash: v.optional(v.string()),
        }),
      ),
      name: v.optional(v.string()),
      hash: v.optional(v.string()),
      commit: v.optional(v.string()),
      isDefault: v.optional(v.boolean()),
    }),
  ),
});

const negativeManifestCache = new Map<string, number>();

export function clearManifestCache(): void {
  negativeManifestCache.clear();
}

function recordNegativeManifest(repoDid: string, nowMs: number): void {
  if (negativeManifestCache.size >= maxNegativeCacheEntries) {
    for (const [key, expiresAt] of negativeManifestCache) {
      if (expiresAt <= nowMs) {
        negativeManifestCache.delete(key);
      }
    }
    if (negativeManifestCache.size >= maxNegativeCacheEntries) {
      const oldestKey = negativeManifestCache.keys().next().value;
      if (oldestKey !== undefined) {
        negativeManifestCache.delete(oldestKey);
      }
    }
  }
  negativeManifestCache.set(repoDid, nowMs + negativeCacheTtlMs);
}

export type ParsedRepoIdentifier =
  | { kind: "bare"; did: string }
  | { kind: "qualified"; did: string; name: string };

export function parseRepoIdentifier(raw: string): ParsedRepoIdentifier | null {
  const qualified = parseRepoParam(raw);
  if (qualified) {
    return { kind: "qualified", did: qualified.did, name: qualified.name };
  }
  if (
    (raw.startsWith("did:plc:") || raw.startsWith("did:web:")) &&
    !raw.includes("/") &&
    !raw.includes("?") &&
    !raw.includes("#")
  ) {
    return { kind: "bare", did: raw };
  }
  return null;
}

export function isHex40(value: string): boolean {
  if (value.length !== 40) {
    return false;
  }
  for (let i = 0; i < 40; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isUpperHex = code >= 65 && code <= 70;
    const isLowerHex = code >= 97 && code <= 102;
    if (!isDigit && !isUpperHex && !isLowerHex) {
      return false;
    }
  }
  return true;
}

function findDidService(
  services: readonly DidDocumentService[],
  repoDid: string,
  fragment: string,
  fallbackType: string,
): DidDocumentService | null {
  return (
    services.find(
      (entry) => entry.id === `#${fragment}` || entry.id === `${repoDid}#${fragment}`,
    ) ??
    services.find((entry) => entry.type === fallbackType) ??
    null
  );
}

function extractGitHubRepoFromExternalUri(uri: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") {
    return null;
  }
  return extractRepoFullNameFromUrl(uri);
}

function spindleMatchesTarget(
  declaredSpindle: string | undefined,
  spindleDid: string | null,
  spindleHostname: string | null,
): boolean {
  if (declaredSpindle === undefined) {
    return true;
  }
  const normalized = declaredSpindle.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (spindleDid && normalized === spindleDid.toLowerCase()) {
    return true;
  }
  if (spindleHostname && normalized === spindleHostname.toLowerCase()) {
    return true;
  }
  if (spindleHostname && normalized === `did:web:${spindleHostname.toLowerCase()}`) {
    return true;
  }
  return false;
}

async function findMatchingGitHubProject(
  db: SqlDatabase,
  githubFullName: string,
): Promise<Project | null> {
  const bySlug = await getProjectBySlug(db, githubFullName);
  if (bySlug) {
    return bySlug;
  }
  const urlCandidates = [
    `https://github.com/${githubFullName}`,
    `https://github.com/${githubFullName}/`,
    `https://github.com/${githubFullName}.git`,
    `http://github.com/${githubFullName}`,
    `http://github.com/${githubFullName}/`,
    `http://github.com/${githubFullName}.git`,
  ];
  const placeholders = urlCandidates.map(() => "?").join(", ");
  const row = await db.first<{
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
    repo_did: string | null;
    default_branch_confirmed: number;
    created_at: number;
    updated_at: number;
  }>(
    `SELECT * FROM projects
     WHERE lower(slug) = ? OR lower(repo_url) IN (${placeholders})
     LIMIT 1`,
    [githubFullName, ...urlCandidates],
  );
  if (!row) {
    return null;
  }
  const candidate: Project = {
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
    repoDid: row.repo_did,
    defaultBranchConfirmed: row.default_branch_confirmed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return projectMatchesGitHubRepo(candidate, githubFullName) ? candidate : null;
}

export interface ManifestResolvedRepo {
  project: Project;
  repoDid: string;
  ownerDid: string;
  repoName: string;
  knotHost: string | null;
  knotDid: string | null;
  visibility: Visibility;
}

function deriveRepoUrl(knotHost: string | null, repoDid: string, repoName: string): string {
  if (!knotHost) {
    return `https://tangled.org/${repoDid}/${repoName}`;
  }
  const host = knotHost.startsWith("did:web:") ? knotHost.slice("did:web:".length) : knotHost;
  return `https://${host}/${repoDid}/${repoName}`;
}

export async function resolveRepoFromManifest(params: {
  db: SqlDatabase;
  config: LoadedConfig;
  repoDid: string;
  spindleDid: string | null;
  spindleHostname: string | null;
  adminDids?: readonly string[];
  fetchImpl?: typeof fetch;
  allowInsecureLocalhost?: boolean;
}): Promise<ManifestResolvedRepo | null> {
  const nowMs = Date.now();
  const negExpiresAt = negativeManifestCache.get(params.repoDid);
  if (negExpiresAt !== undefined && negExpiresAt > nowMs) {
    return null;
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const allowInsecureLocalhost = params.allowInsecureLocalhost ?? false;
  let didDoc;
  try {
    didDoc = await fetchDidDocument({
      did: params.repoDid,
      plcDirectoryUrl: params.config.spindle.plcDirectoryUrl,
      fetchImpl,
      fetchTimeoutMs: externalFetchTimeoutMs,
      allowInsecureLocalhost,
    });
  } catch {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }

  const pdsService = findDidService(
    didDoc.service,
    params.repoDid,
    "atproto_pds",
    "AtprotoPersonalDataServer",
  );
  if (!pdsService?.serviceEndpoint) {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  let pdsUrl: string;
  try {
    pdsUrl = normalizeExternalApiBaseUrl(pdsService.serviceEndpoint, "PDS endpoint", {
      allowInsecureLocalhost,
    });
  } catch {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }

  const knotService = findDidService(didDoc.service, params.repoDid, "tangled_knot", "TangledKnot");
  const rawKnot = knotService?.serviceEndpoint ?? null;
  const knotHost = rawKnot ? validateKnotHostOrDid(rawKnot) : null;
  const knotDid = knotHost ? normalizeKnotDid(knotHost) : null;

  const manifestUrl = new URL(`${pdsUrl}/xrpc/com.atproto.repo.getRecord`);
  manifestUrl.searchParams.set("repo", params.repoDid);
  manifestUrl.searchParams.set("collection", "org.tangled.repo.manifest");
  manifestUrl.searchParams.set("rkey", "self");

  let response: Response;
  try {
    response = await fetchImpl(manifestUrl.toString(), {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(externalFetchTimeoutMs),
    });
  } catch {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  if (!response.ok) {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  const bytesResult = await readBoundedBytes(response, maxManifestBytes, "repo manifest");
  if (!bytesResult.ok) {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(textDecoder.decode(bytesResult.value));
  } catch {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  const parsed = v.safeParse(getRecordResponseSchema, rawJson);
  if (!parsed.success) {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }
  const manifest = parsed.output.value;
  if (!spindleMatchesTarget(manifest.spindle, params.spindleDid, params.spindleHostname)) {
    recordNegativeManifest(params.repoDid, Date.now());
    return null;
  }

  const ownerDid = manifest.declaration.owner;
  const repoName = manifest.declaration.name;
  const visibility: Visibility = manifest.visibility === "public" ? "public" : "private";
  // Admission and admin checks only trust the resolved repo DID, never self-asserted declaration.owner
  const isAdmin = params.adminDids?.includes(params.repoDid) ?? false;
  const admitted =
    isAdmin ||
    isDidAllowedByAdmission({
      did: params.repoDid,
      admission: params.config.spindle.admission,
      allowedDids: params.config.spindle.allowedDids,
    });
  if (!admitted) {
    return null;
  }

  const sourceUri =
    manifest.source?.$type === "org.tangled.repo.defs#sourceExternal" &&
    typeof manifest.source.uri === "string"
      ? manifest.source.uri
      : null;
  const githubFullName = sourceUri ? extractGitHubRepoFromExternalUri(sourceUri) : null;

  let project: Project | null = null;
  if (githubFullName !== null) {
    const matched = await findMatchingGitHubProject(params.db, githubFullName.toLowerCase());
    if (matched) {
      if (matched.repoDid && matched.repoDid !== params.repoDid) {
        return null;
      }
      const bound = await bindProjectTangledIdentity(params.db, {
        projectId: matched.id,
        repoDid: params.repoDid,
        knotDid,
      });
      if (!bound) {
        return null;
      }
      project =
        (await getProjectByRepoDid(params.db, params.repoDid)) ??
        ({
          ...matched,
          repoDid: params.repoDid,
          knotDid: knotDid ?? matched.knotDid ?? null,
        } satisfies Project);
    } else if (isOwnerAllowed(githubFullName, params.config.allowedOwners)) {
      const created = await upsertProject(params.db, {
        slug: githubFullName,
        displayName: githubFullName,
        forge: "github",
        repoUrl: `https://github.com/${githubFullName}`,
        visibility,
        enabled: true,
        knotDid,
      });
      const bound = await bindProjectTangledIdentity(params.db, {
        projectId: created.id,
        repoDid: params.repoDid,
        knotDid,
      });
      if (!bound) {
        return null;
      }
      project =
        (await getProjectByRepoDid(params.db, params.repoDid)) ??
        ({
          ...created,
          repoDid: params.repoDid,
          knotDid: knotDid ?? created.knotDid ?? null,
        } satisfies Project);
    }
  }

  if (!project) {
    const tangledSlug = buildTangledProjectSlug(ownerDid, repoName);
    const existingTangled = await getProjectBySlug(params.db, tangledSlug);
    if (existingTangled?.repoDid && existingTangled.repoDid !== params.repoDid) {
      return null;
    }
    const targetProject =
      existingTangled ??
      (await upsertProject(params.db, {
        slug: tangledSlug,
        displayName: repoName,
        forge: "tangled",
        repoUrl: deriveRepoUrl(knotHost, params.repoDid, repoName),
        visibility,
        knotDid,
      }));
    const bound = await bindProjectTangledIdentity(params.db, {
      projectId: targetProject.id,
      repoDid: params.repoDid,
      knotDid,
    });
    if (!bound) {
      return null;
    }
    project =
      (await getProjectByRepoDid(params.db, params.repoDid)) ??
      ({
        ...targetProject,
        repoDid: params.repoDid,
        knotDid: knotDid ?? targetProject.knotDid ?? null,
      } satisfies Project);
  }

  return {
    project,
    repoDid: params.repoDid,
    ownerDid,
    repoName,
    knotHost,
    knotDid,
    visibility,
  };
}

export async function fetchKnotBranchHeadCommit(params: {
  knot: string;
  repoDid: string;
  preferredBranch?: string;
  fetchImpl?: typeof fetch;
  allowInsecureLocalhost?: boolean;
}): Promise<string | null> {
  const hostOrDid = params.knot.startsWith("did:web:")
    ? params.knot.slice("did:web:".length)
    : params.knot;
  let baseUrl: string;
  try {
    const raw = hostOrDid.includes("://") ? hostOrDid : `https://${hostOrDid}`;
    baseUrl = normalizeExternalApiBaseUrl(raw, "knot endpoint", {
      allowInsecureLocalhost: params.allowInsecureLocalhost,
    });
  } catch {
    return null;
  }
  const url = new URL(`${baseUrl}/xrpc/org.tangled.repo.branches`);
  url.searchParams.set("repo", params.repoDid);
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url.toString(), {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(externalFetchTimeoutMs),
    });
    if (!response.ok) {
      return null;
    }
    const bytesResult = await readBoundedBytes(response, maxKnotBranchesBytes, "knot branches");
    if (!bytesResult.ok) {
      return null;
    }
    const parsed = v.safeParse(
      knotBranchesResponseSchema,
      JSON.parse(textDecoder.decode(bytesResult.value)),
    );
    if (!parsed.success || parsed.output.branches.length === 0) {
      return null;
    }
    const branches = parsed.output.branches;
    const preferred =
      branches.find(
        (branch) =>
          params.preferredBranch !== undefined &&
          (branch.name === params.preferredBranch ||
            branch.reference?.name === params.preferredBranch),
      ) ??
      branches.find((branch) => branch.isDefault === true) ??
      branches[0];
    const hash = preferred?.reference?.hash ?? preferred?.hash ?? preferred?.commit;
    return typeof hash === "string" && isHex40(hash) ? hash : null;
  } catch {
    return null;
  }
}
