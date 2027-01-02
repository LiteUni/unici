import * as v from "valibot";
import type { Project, Visibility } from "../../shared/protocol.ts";
import type { SqlDatabase } from "../db/database.ts";
import { listProjects, updateProjectDefaultBranch, upsertProject } from "../db/repository.ts";
import type { GitHubAppTokenProvider } from "../facades/github-checks.ts";
import { readBoundedBytes } from "../http/body.ts";
import {
  assertSafePathSegment,
  extractRepoFullNameFromUrl,
  isDisallowedExternalHost,
  normalizeExternalApiBaseUrl,
} from "../http/url.ts";

const defaultGitHubApiBaseUrl = "https://api.github.com";
const maxRepoMetadataBytes = 64 * 1024;
const textDecoder = new TextDecoder();

const githubRepoMetadataSchema = v.object({
  default_branch: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(255))),
  private: v.optional(v.boolean()),
});

export interface ParsedGitHubRepo {
  owner: string;
  name: string;
  fullName: string;
}

export function parseGitHubRepoFullName(raw: string): ParsedGitHubRepo | null {
  const parts = raw.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const owner = parts[0] ?? "";
  const name = parts[1] ?? "";
  if (owner.length === 0 || name.length === 0) {
    return null;
  }
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    return null;
  }
  for (const segment of [owner, name]) {
    for (let i = 0; i < segment.length; i += 1) {
      const code = segment.charCodeAt(i);
      if (code <= 0x20 || code === 0x7f || segment[i] === "\\") {
        return null;
      }
    }
  }
  return { owner, name, fullName: `${owner}/${name}` };
}

export function isOwnerAllowed(repoFullName: string, allowedOwners: readonly string[]): boolean {
  if (allowedOwners.length === 0) {
    return false;
  }
  const parsed = parseGitHubRepoFullName(repoFullName);
  if (!parsed) {
    return false;
  }
  const normalizedOwner = parsed.owner.toLowerCase();
  return allowedOwners.some((entry) => entry.toLowerCase() === normalizedOwner);
}

export function projectMatchesGitHubRepo(
  project: Pick<Project, "slug" | "repoUrl">,
  repoFullName: string,
): boolean {
  const target = repoFullName.toLowerCase();
  if (project.slug.toLowerCase() === target) {
    return true;
  }
  return extractRepoFullNameFromUrl(project.repoUrl) === target;
}

export type ResolveGitHubProjectResult =
  | { ok: true; project: Project; autoCreated: boolean }
  | { ok: false; reason: "disabled"; project: Project }
  | { ok: false; reason: "not_allowlisted"; project: null };

export async function resolveGitHubProject(params: {
  db: SqlDatabase;
  repoFullName: string;
  allowedOwners: readonly string[];
  defaultBranch?: string;
  visibility?: Visibility;
  projects?: readonly Project[];
}): Promise<ResolveGitHubProjectResult> {
  const projects = params.projects ?? (await listProjects(params.db));
  const existing = projects.find((entry) => projectMatchesGitHubRepo(entry, params.repoFullName));
  if (existing) {
    if (!existing.enabled) {
      return { ok: false, reason: "disabled", project: existing };
    }
    return { ok: true, project: existing, autoCreated: false };
  }

  const parsed = parseGitHubRepoFullName(params.repoFullName);
  if (!parsed || !isOwnerAllowed(parsed.fullName, params.allowedOwners)) {
    return { ok: false, reason: "not_allowlisted", project: null };
  }

  const created = await upsertProject(params.db, {
    slug: parsed.fullName.toLowerCase(),
    displayName: parsed.fullName,
    forge: "github",
    repoUrl: `https://github.com/${parsed.fullName}`,
    defaultBranch: params.defaultBranch ?? "main",
    // Default new auto-registered repositories to private unless the caller confirmed public visibility
    visibility: params.visibility ?? "private",
    enabled: true,
  });
  return { ok: true, project: created, autoCreated: true };
}

export async function confirmGitHubRepoMetadata(params: {
  db: SqlDatabase;
  project: Project;
  repoFullName: string;
  githubAppTokens?: GitHubAppTokenProvider;
  installationId?: string | null;
  apiBaseUrl?: string;
  allowInsecureLocalhost?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<Project> {
  if (params.project.defaultBranchConfirmed === true) {
    return params.project;
  }
  const parsedRepo = parseGitHubRepoFullName(params.repoFullName);
  if (!parsedRepo) {
    return params.project;
  }

  let token: string | null = null;
  if (params.githubAppTokens && params.installationId) {
    try {
      token = await params.githubAppTokens.getInstallationToken(params.installationId);
    } catch {
      token = null;
    }
  }
  if (token === null && params.project.visibility !== "public") {
    return params.project;
  }

  let apiBaseUrl: string;
  try {
    apiBaseUrl = normalizeExternalApiBaseUrl(
      params.apiBaseUrl ?? defaultGitHubApiBaseUrl,
      "github apiBaseUrl",
      { allowInsecureLocalhost: params.allowInsecureLocalhost },
    );
    const parsedUrl = new URL(apiBaseUrl);
    if (!params.allowInsecureLocalhost && isDisallowedExternalHost(parsedUrl.hostname)) {
      return params.project;
    }
  } catch {
    return params.project;
  }

  const owner = assertSafePathSegment(parsedRepo.owner, "github owner");
  const name = assertSafePathSegment(parsedRepo.name, "github repo name");
  const fetchImpl = params.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${apiBaseUrl}/repos/${owner}/${name}`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "unici",
        ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      },
    });
  } catch {
    return params.project;
  }
  if (response.status !== 200) {
    return params.project;
  }

  let rawBody: unknown;
  try {
    const bytesResult = await readBoundedBytes(
      response,
      maxRepoMetadataBytes,
      "github repo metadata",
    );
    if (!bytesResult.ok) {
      return params.project;
    }
    rawBody = JSON.parse(textDecoder.decode(bytesResult.value));
  } catch {
    return params.project;
  }
  const parsed = v.safeParse(githubRepoMetadataSchema, rawBody);
  if (!parsed.success || !parsed.output.default_branch) {
    return params.project;
  }

  const nextDefaultBranch = parsed.output.default_branch;
  await updateProjectDefaultBranch(params.db, {
    projectId: params.project.id,
    defaultBranch: nextDefaultBranch,
    confirmed: true,
  });

  let nextVisibility = params.project.visibility;
  if (parsed.output.private !== undefined) {
    const confirmedVisibility: Visibility = parsed.output.private ? "private" : "public";
    if (confirmedVisibility !== params.project.visibility) {
      await params.db.run("UPDATE projects SET visibility = ?, updated_at = ? WHERE id = ?", [
        confirmedVisibility,
        Date.now(),
        params.project.id,
      ]);
      nextVisibility = confirmedVisibility;
    }
  }

  return {
    ...params.project,
    defaultBranch: nextDefaultBranch,
    defaultBranchConfirmed: true,
    visibility: nextVisibility,
  };
}
