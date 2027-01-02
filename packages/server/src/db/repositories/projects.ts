import type { ForgeKind, Jobset, Project, Visibility } from "@unici/shared";
import type { SqlDatabase } from "../database.ts";
import { mapJobset, mapProject, type JobsetRow, type ProjectRow } from "../mappers.ts";

export interface UpsertProjectInput {
  id?: string;
  slug: string;
  displayName: string;
  description?: string;
  forge: ForgeKind;
  repoUrl: string;
  defaultBranch?: string;
  visibility?: Visibility;
  enabled?: boolean;
  knotDid?: string | null;
}

export interface UpsertJobsetInput {
  id?: string;
  projectId: string;
  name: string;
  description?: string;
  branch?: string | null;
  flakeRef?: string | null;
  enabled?: boolean;
  hidden?: boolean;
  checkIntervalSec?: number;
  schedulingShares?: number;
  keepNr?: number;
}

export async function upsertProject(db: SqlDatabase, input: UpsertProjectInput): Promise<Project> {
  const now = Date.now();
  const id = input.id ?? crypto.randomUUID();
  await db.run(
    `INSERT INTO projects (
      id, slug, display_name, description, forge, repo_url, default_branch, visibility, enabled, knot_did, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      display_name = excluded.display_name,
      description = excluded.description,
      forge = excluded.forge,
      repo_url = excluded.repo_url,
      default_branch = excluded.default_branch,
      visibility = excluded.visibility,
      enabled = excluded.enabled,
      knot_did = COALESCE(excluded.knot_did, projects.knot_did),
      updated_at = excluded.updated_at`,
    [
      id,
      input.slug,
      input.displayName,
      input.description ?? "",
      input.forge,
      input.repoUrl,
      input.defaultBranch ?? "main",
      input.visibility ?? "public",
      (input.enabled ?? true) ? 1 : 0,
      input.knotDid ?? null,
      now,
      now,
    ],
  );
  const row = await db.first<ProjectRow>("SELECT * FROM projects WHERE slug = ?", [input.slug]);
  if (!row) {
    throw new Error(`Project missing after upsert: ${input.slug}`);
  }
  return mapProject(row);
}

export async function getProjectBySlug(db: SqlDatabase, slug: string): Promise<Project | null> {
  const row = await db.first<ProjectRow>("SELECT * FROM projects WHERE slug = ?", [slug]);
  return row ? mapProject(row) : null;
}

export async function getProjectByRepoDid(
  db: SqlDatabase,
  repoDid: string,
): Promise<Project | null> {
  const row = await db.first<ProjectRow>("SELECT * FROM projects WHERE repo_did = ?", [repoDid]);
  return row ? mapProject(row) : null;
}

export async function bindProjectTangledIdentity(
  db: SqlDatabase,
  params: { projectId: string; repoDid: string; knotDid?: string | null },
): Promise<boolean> {
  const result = await db.run(
    `UPDATE projects
     SET repo_did = ?, knot_did = COALESCE(?, knot_did), updated_at = ?
     WHERE id = ? AND (repo_did IS NULL OR repo_did = ?)`,
    [params.repoDid, params.knotDid ?? null, Date.now(), params.projectId, params.repoDid],
  );
  return result.changes === 1;
}

export async function updateProjectDefaultBranch(
  db: SqlDatabase,
  params: { projectId: string; defaultBranch: string; confirmed: boolean },
): Promise<void> {
  const now = Date.now();
  if (params.confirmed) {
    await db.run(
      `UPDATE projects
       SET default_branch = ?, default_branch_confirmed = 1, updated_at = ?
       WHERE id = ?`,
      [params.defaultBranch, now, params.projectId],
    );
    return;
  }
  await db.run(
    `UPDATE projects
     SET default_branch = ?, updated_at = ?
     WHERE id = ? AND default_branch_confirmed = 0`,
    [params.defaultBranch, now, params.projectId],
  );
}

export async function listProjects(db: SqlDatabase): Promise<Project[]> {
  const rows = await db.all<ProjectRow>("SELECT * FROM projects ORDER BY slug ASC");
  return rows.map(mapProject);
}

export async function upsertJobset(db: SqlDatabase, input: UpsertJobsetInput): Promise<Jobset> {
  const now = Date.now();
  const id = input.id ?? crypto.randomUUID();
  await db.run(
    `INSERT INTO jobsets (
      id, project_id, name, description, branch, flake_ref, enabled, hidden,
      check_interval_sec, scheduling_shares, keep_nr, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, name) DO UPDATE SET
      description = excluded.description,
      branch = excluded.branch,
      flake_ref = excluded.flake_ref,
      enabled = excluded.enabled,
      hidden = excluded.hidden,
      check_interval_sec = excluded.check_interval_sec,
      scheduling_shares = excluded.scheduling_shares,
      keep_nr = excluded.keep_nr,
      updated_at = excluded.updated_at`,
    [
      id,
      input.projectId,
      input.name,
      input.description ?? "",
      input.branch ?? null,
      input.flakeRef ?? null,
      (input.enabled ?? true) ? 1 : 0,
      (input.hidden ?? false) ? 1 : 0,
      input.checkIntervalSec ?? 300,
      input.schedulingShares ?? 100,
      input.keepNr ?? 3,
      now,
      now,
    ],
  );
  const row = await db.first<JobsetRow>("SELECT * FROM jobsets WHERE project_id = ? AND name = ?", [
    input.projectId,
    input.name,
  ]);
  if (!row) {
    throw new Error(`Jobset missing after upsert: ${input.projectId}/${input.name}`);
  }
  return mapJobset(row);
}

export async function getJobset(
  db: SqlDatabase,
  projectId: string,
  name: string,
): Promise<Jobset | null> {
  const row = await db.first<JobsetRow>("SELECT * FROM jobsets WHERE project_id = ? AND name = ?", [
    projectId,
    name,
  ]);
  return row ? mapJobset(row) : null;
}

export async function listJobsetsForProject(db: SqlDatabase, projectId: string): Promise<Jobset[]> {
  const rows = await db.all<JobsetRow>(
    "SELECT * FROM jobsets WHERE project_id = ? ORDER BY name ASC",
    [projectId],
  );
  return rows.map(mapJobset);
}
