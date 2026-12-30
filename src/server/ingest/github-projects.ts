import type { Project, Visibility } from "../../shared/protocol.ts";
import type { SqlDatabase } from "../db/database.ts";
import { listProjects, upsertProject } from "../db/repository.ts";
import { extractRepoFullNameFromUrl } from "../http/url.ts";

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
