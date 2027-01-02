import type {
  Attempt,
  AttemptStatus,
  Build,
  BuildOutput,
  BuildStatus,
  EvalBinding,
  Evaluation,
  EvaluationStatus,
  FailureKind,
  ForgeKind,
  Jobset,
  Project,
  ResourceLedgerEntry,
  TrustTier,
  Visibility,
} from "../../shared/protocol.ts";
import { terminalBuildStatuses } from "../../shared/protocol.ts";
import { encodeUtf8 } from "../../shared/encoding.ts";
import { isAsciiDigits, maxHydraNumericId, toHydraNumericId } from "../../shared/hydra-id.ts";
import type { SqlDatabase, SqlStatement } from "./database.ts";

interface ProjectRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  forge: ForgeKind;
  repo_url: string;
  default_branch: string;
  visibility: Visibility;
  enabled: number;
  knot_did: string | null;
  repo_did: string | null;
  default_branch_confirmed: number;
  created_at: number;
  updated_at: number;
}

interface JobsetRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  branch: string | null;
  flake_ref: string | null;
  enabled: number;
  hidden: number;
  check_interval_sec: number;
  scheduling_shares: number;
  keep_nr: number;
  created_at: number;
  updated_at: number;
}

interface EvaluationRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  flake_lock: string | null;
  hydra_id: number | null;
  status: EvaluationStatus;
  trust_tier: TrustTier;
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
}

interface EvalBindingRow {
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

interface BuildRow {
  id: string;
  evaluation_id: string;
  project_id: string;
  jobset_id: string;
  attr_path: string;
  system: string;
  drv_path: string;
  nix_name: string;
  hydra_id: number | null;
  status: BuildStatus;
  trust_tier: TrustTier;
  priority: number;
  is_cached: number;
  depends_on_drv_paths: string;
  current_attempt_id: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface BuildOutputRow {
  id: string;
  build_id: string;
  name: string;
  out_path: string;
  nar_hash: string | null;
  nar_size: number | null;
}

interface AttemptRow {
  id: string;
  build_id: string;
  attempt_no: number;
  provider_id: string | null;
  runner_name: string | null;
  external_run_id: string | null;
  status: AttemptStatus;
  failure_kind: FailureKind | null;
  failure_message: string | null;
  exit_code: number | null;
  memory_mb_hint: number | null;
  disk_gb_hint: number | null;
  started_at: number;
  last_heartbeat_at: number | null;
  finished_at: number | null;
  created_at: number;
}

interface ResourceLedgerRow {
  project_id: string;
  attr_path: string;
  system: string;
  min_memory_mb: number;
  min_disk_gb: number;
  min_timeout_sec: number;
  last_failure_kind: FailureKind | null;
  escalation_count: number;
  updated_at: number;
}

interface LogChunkRow {
  id: number;
  build_id: string;
  attempt_id: string | null;
  stream: "stdout" | "stderr" | "system";
  encoding: string;
  payload: Uint8Array | ArrayBuffer;
  byte_length: number;
  created_at: number;
}

interface ProviderCooldownRow {
  provider_id: string;
  reason: string | null;
  cooldown_until: number;
  updated_at: number;
}

interface SpindleSecretRow {
  repo_did: string;
  secret_key: string;
  ciphertext: Uint8Array | ArrayBuffer | number[];
  iv: Uint8Array | ArrayBuffer | number[];
  created_by: string;
  created_at: number;
}

export interface SpindleSecretRecord {
  repoDid: string;
  key: string;
  ciphertext: Uint8Array;
  iv: Uint8Array;
  createdBy: string;
  createdAt: number;
}

export interface LogChunkRecord {
  id: number;
  buildId: string;
  attemptId: string | null;
  stream: "stdout" | "stderr" | "system";
  encoding: string;
  payload: Uint8Array;
  byteLength: number;
  createdAt: number;
}

export interface ProviderCooldownRecord {
  providerId: string;
  reason: string | null;
  cooldownUntil: number;
  updatedAt: number;
}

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

export interface FindOrCreateEvaluationInput {
  id?: string;
  projectId: string;
  jobsetId: string;
  commitSha: string;
  gitRef?: string | null;
  flakeRef?: string | null;
  trustTier?: TrustTier;
  retry?: boolean;
}

export type AddEvalBindingInput =
  | {
      id?: string;
      evaluationId: string;
      platform: "github";
      repoFullName?: string | null;
      installationId?: string | null;
      checkSuiteId?: string | null;
      workflowRunId?: string | null;
      prNumber?: number | null;
      externalRef?: string | null;
    }
  | {
      id?: string;
      evaluationId: string;
      platform: "tangled";
      repoDid?: string | null;
      repoName?: string | null;
      pipelineId?: string | null;
      pullRkey?: string | null;
      externalRef?: string | null;
    };

export interface BuildPlanOutputInput {
  name: string;
  outPath: string;
  narHash?: string | null;
  narSize?: number | null;
}

export interface BuildPlanItemInput {
  attrPath: string;
  system: string;
  drvPath: string;
  nixName: string;
  isCached?: boolean;
  priority?: number;
  trustTier?: TrustTier;
  dependsOnDrvPaths?: string[];
  outputs: BuildPlanOutputInput[];
}

export interface CreateAttemptInput {
  id?: string;
  buildId: string;
  providerId?: string | null;
  runnerName?: string | null;
  externalRunId?: string | null;
  memoryMbHint?: number | null;
  diskGbHint?: number | null;
}

export interface CompleteAttemptInput {
  attemptId: string;
  status: Exclude<AttemptStatus, "dispatched" | "running">;
  failureKind?: FailureKind | null;
  failureMessage?: string | null;
  exitCode?: number | null;
  finishedAt?: number;
}

export interface AppendLogChunkInput {
  buildId: string;
  attemptId?: string | null;
  stream?: "stdout" | "stderr" | "system";
  encoding?: string;
  payload: Uint8Array | string;
}

export interface EscalateResourceLedgerInput {
  projectId: string;
  attrPath: string;
  system: string;
  minMemoryMb?: number;
  minDiskGb?: number;
  minTimeoutSec?: number;
  lastFailureKind?: FailureKind | null;
  incrementEscalation?: boolean;
}

const terminalStatusSet = new Set<BuildStatus>(terminalBuildStatuses);

function isBlockingFailureStatus(status: BuildStatus | undefined): boolean {
  return (
    status === "failed_build" ||
    status === "dependency_failed" ||
    status === "aborted_infra" ||
    status === "cancelled"
  );
}

function mapProject(row: ProjectRow): Project {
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
    repoDid: row.repo_did,
    defaultBranchConfirmed: row.default_branch_confirmed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapJobset(row: JobsetRow): Jobset {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    branch: row.branch,
    flakeRef: row.flake_ref,
    enabled: row.enabled === 1,
    hidden: row.hidden === 1,
    checkIntervalSec: row.check_interval_sec,
    schedulingShares: row.scheduling_shares,
    keepNr: row.keep_nr,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEvaluation(row: EvaluationRow): Evaluation {
  return {
    id: row.id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    commitSha: row.commit_sha,
    runSeq: row.run_seq,
    gitRef: row.git_ref,
    flakeRef: row.flake_ref,
    flakeLock: row.flake_lock,
    hydraId: row.hydra_id,
    status: row.status,
    trustTier: row.trust_tier,
    evalError: row.eval_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function mapEvalBinding(row: EvalBindingRow): EvalBinding {
  if (row.platform === "github") {
    return {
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
    };
  }
  return {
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
}

function mapBuildOutput(row: BuildOutputRow): BuildOutput {
  return {
    id: row.id,
    buildId: row.build_id,
    name: row.name,
    outPath: row.out_path,
    narHash: row.nar_hash,
    narSize: row.nar_size,
  };
}

function mapBuild(row: BuildRow, outputs: BuildOutput[]): Build {
  return {
    id: row.id,
    evaluationId: row.evaluation_id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    attrPath: row.attr_path,
    system: row.system,
    drvPath: row.drv_path,
    nixName: row.nix_name,
    hydraId: row.hydra_id,
    status: row.status,
    trustTier: row.trust_tier,
    priority: row.priority,
    isCached: row.is_cached === 1,
    dependsOnDrvPaths: JSON.parse(row.depends_on_drv_paths) as string[],
    currentAttemptId: row.current_attempt_id,
    outputs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function mapAttempt(row: AttemptRow): Attempt {
  return {
    id: row.id,
    buildId: row.build_id,
    attemptNo: row.attempt_no,
    providerId: row.provider_id,
    runnerName: row.runner_name,
    externalRunId: row.external_run_id,
    status: row.status,
    failureKind: row.failure_kind,
    failureMessage: row.failure_message,
    exitCode: row.exit_code,
    memoryMbHint: row.memory_mb_hint,
    diskGbHint: row.disk_gb_hint,
    startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

function mapResourceLedger(row: ResourceLedgerRow): ResourceLedgerEntry {
  return {
    projectId: row.project_id,
    attrPath: row.attr_path,
    system: row.system,
    minMemoryMb: row.min_memory_mb,
    minDiskGb: row.min_disk_gb,
    minTimeoutSec: row.min_timeout_sec,
    lastFailureKind: row.last_failure_kind,
    escalationCount: row.escalation_count,
    updatedAt: row.updated_at,
  };
}

function toUint8Array(value: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function mapLogChunk(row: LogChunkRow): LogChunkRecord {
  return {
    id: row.id,
    buildId: row.build_id,
    attemptId: row.attempt_id,
    stream: row.stream,
    encoding: row.encoding,
    payload: toUint8Array(row.payload),
    byteLength: row.byte_length,
    createdAt: row.created_at,
  };
}

function mapSpindleSecret(row: SpindleSecretRow): SpindleSecretRecord {
  return {
    repoDid: row.repo_did,
    key: row.secret_key,
    ciphertext: toUint8Array(row.ciphertext),
    iv: toUint8Array(row.iv),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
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

export async function findOrCreateEvaluation(
  db: SqlDatabase,
  input: FindOrCreateEvaluationInput,
): Promise<{ evaluation: Evaluation; created: boolean }> {
  const now = Date.now();
  const latest = await db.first<EvaluationRow>(
    `SELECT * FROM evaluations
     WHERE project_id = ? AND commit_sha = ?
     ORDER BY run_seq DESC LIMIT 1`,
    [input.projectId, input.commitSha],
  );
  if (latest && !input.retry) {
    return { evaluation: mapEvaluation(latest), created: false };
  }

  // Loop handles concurrent inserts colliding on UNIQUE(project_id, commit_sha, run_seq)
  let nextSeq = latest ? latest.run_seq + 1 : 1;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = input.id && attempt === 0 ? input.id : crypto.randomUUID();
    const insertResult = await db.run(
      `INSERT OR IGNORE INTO evaluations (
        id, project_id, jobset_id, commit_sha, run_seq, git_ref, flake_ref,
        hydra_id, status, trust_tier, started_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [
        id,
        input.projectId,
        input.jobsetId,
        input.commitSha,
        nextSeq,
        input.gitRef ?? null,
        input.flakeRef ?? null,
        toHydraNumericId(id),
        input.trustTier ?? "trusted_only",
        now,
        now,
      ],
    );
    if (insertResult.changes === 1) {
      const createdRow = await db.first<EvaluationRow>("SELECT * FROM evaluations WHERE id = ?", [
        id,
      ]);
      if (!createdRow) {
        throw new Error(`Evaluation missing after insert: ${id}`);
      }
      return { evaluation: mapEvaluation(createdRow), created: true };
    }
    const existing = await db.first<EvaluationRow>(
      `SELECT * FROM evaluations
       WHERE project_id = ? AND commit_sha = ?
       ORDER BY run_seq DESC LIMIT 1`,
      [input.projectId, input.commitSha],
    );
    if (existing && !input.retry) {
      return { evaluation: mapEvaluation(existing), created: false };
    }
    nextSeq = existing ? existing.run_seq + 1 : nextSeq + 1;
  }
  throw new Error(
    `Failed to allocate evaluation run_seq for ${input.projectId}@${input.commitSha}`,
  );
}

export async function addEvalBinding(
  db: SqlDatabase,
  input: AddEvalBindingInput,
): Promise<EvalBinding> {
  const id = input.id ?? crypto.randomUUID();
  const now = Date.now();
  if (input.platform === "github") {
    await db.run(
      `INSERT INTO eval_bindings (
        id, evaluation_id, platform, repo_full_name, installation_id,
        check_suite_id, workflow_run_id, pr_number, external_ref, created_at
      ) VALUES (?, ?, 'github', ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.evaluationId,
        input.repoFullName ?? null,
        input.installationId ?? null,
        input.checkSuiteId ?? null,
        input.workflowRunId ?? null,
        input.prNumber ?? null,
        input.externalRef ?? null,
        now,
      ],
    );
  } else {
    await db.run(
      `INSERT INTO eval_bindings (
        id, evaluation_id, platform, repo_did, repo_name, pipeline_id, pull_rkey, external_ref, created_at
      ) VALUES (?, ?, 'tangled', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.evaluationId,
        input.repoDid ?? null,
        input.repoName ?? null,
        input.pipelineId ?? null,
        input.pullRkey ?? null,
        input.externalRef ?? null,
        now,
      ],
    );
  }
  const row = await db.first<EvalBindingRow>("SELECT * FROM eval_bindings WHERE id = ?", [id]);
  if (!row) {
    throw new Error(`EvalBinding missing after insert: ${id}`);
  }
  return mapEvalBinding(row);
}

export async function listEvalBindings(
  db: SqlDatabase,
  evaluationId: string,
): Promise<EvalBinding[]> {
  const rows = await db.all<EvalBindingRow>(
    "SELECT * FROM eval_bindings WHERE evaluation_id = ? ORDER BY created_at ASC",
    [evaluationId],
  );
  return rows.map(mapEvalBinding);
}

interface GroupedBuildPlan {
  attrPath: string;
  system: string;
  drvPath: string;
  nixName: string;
  isCached: boolean;
  priority: number;
  trustTier: TrustTier;
  dependsOnDrvPaths: Set<string>;
  outputs: Map<string, BuildPlanOutputInput>;
}

export async function upsertBuildPlan(
  db: SqlDatabase,
  params: {
    evaluationId: string;
    projectId: string;
    jobsetId: string;
    trustTier: TrustTier;
    builds: readonly BuildPlanItemInput[];
  },
): Promise<Build[]> {
  const now = Date.now();
  const groupedByDrv = new Map<string, GroupedBuildPlan>();
  const keyToDrv = new Map<string, string>();

  // Group multi-output derivations sharing either drvPath or (system, attrPath) into one Build row
  for (const item of params.builds) {
    const attrKey = `${item.system}\0${item.attrPath}`;
    const canonicalDrv = groupedByDrv.has(item.drvPath)
      ? item.drvPath
      : (keyToDrv.get(attrKey) ?? item.drvPath);
    let group = groupedByDrv.get(canonicalDrv);
    if (!group) {
      group = {
        attrPath: item.attrPath,
        system: item.system,
        drvPath: canonicalDrv,
        nixName: item.nixName,
        isCached: item.isCached ?? false,
        priority: item.priority ?? 100,
        trustTier: item.trustTier ?? params.trustTier,
        dependsOnDrvPaths: new Set<string>(),
        outputs: new Map<string, BuildPlanOutputInput>(),
      };
      groupedByDrv.set(canonicalDrv, group);
      keyToDrv.set(attrKey, canonicalDrv);
    } else {
      group.isCached = group.isCached && (item.isCached ?? false);
      group.priority = Math.min(group.priority, item.priority ?? 100);
    }
    for (const dep of item.dependsOnDrvPaths ?? []) {
      if (dep !== group.drvPath) {
        group.dependsOnDrvPaths.add(dep);
      }
    }
    for (const output of item.outputs) {
      group.outputs.set(output.name, output);
    }
  }

  const existingRows = await db.all<BuildRow>("SELECT * FROM builds WHERE evaluation_id = ?", [
    params.evaluationId,
  ]);
  const existingByDrv = new Map<string, BuildRow>(existingRows.map((row) => [row.drv_path, row]));

  const statusByDrv = new Map<string, BuildStatus>();
  for (const row of existingRows) {
    statusByDrv.set(row.drv_path, row.status);
  }
  for (const group of groupedByDrv.values()) {
    if (group.isCached) {
      statusByDrv.set(group.drvPath, "cached");
    }
  }

  const maxBatchStatements = 200;
  let pendingBatch: SqlStatement[] = [];
  for (const group of groupedByDrv.values()) {
    const existing = existingByDrv.get(group.drvPath);
    const deps = [...group.dependsOnDrvPaths];
    const hasUnfinishedDep = deps.some((dep) => {
      if (!groupedByDrv.has(dep) && !existingByDrv.has(dep)) {
        return false;
      }
      const depStatus = statusByDrv.get(dep);
      return depStatus !== "cached" && depStatus !== "succeeded";
    });
    const hasFailedDep = deps.some((dep) => isBlockingFailureStatus(statusByDrv.get(dep)));

    let status: BuildStatus;
    if (existing && existing.status !== "blocked" && existing.status !== "queued") {
      status = existing.status;
    } else if (group.isCached) {
      status = "cached";
    } else if (hasFailedDep) {
      status = "dependency_failed";
    } else if (hasUnfinishedDep) {
      status = "blocked";
    } else {
      status = "queued";
    }
    statusByDrv.set(group.drvPath, status);

    const buildId = existing?.id ?? crypto.randomUUID();
    const finishedAt =
      status === "cached" || status === "dependency_failed" ? (existing?.finished_at ?? now) : null;
    const groupStatements: SqlStatement[] = [];

    groupStatements.push({
      sql: `INSERT INTO builds (
        id, evaluation_id, project_id, jobset_id, attr_path, system, drv_path, nix_name,
        hydra_id, status, trust_tier, priority, is_cached, depends_on_drv_paths, created_at, updated_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(evaluation_id, drv_path) DO UPDATE SET
        attr_path = excluded.attr_path,
        system = excluded.system,
        nix_name = excluded.nix_name,
        hydra_id = COALESCE(builds.hydra_id, excluded.hydra_id),
        status = CASE WHEN builds.status IN ('blocked', 'queued') THEN excluded.status ELSE builds.status END,
        priority = excluded.priority,
        is_cached = excluded.is_cached,
        depends_on_drv_paths = excluded.depends_on_drv_paths,
        updated_at = excluded.updated_at,
        finished_at = COALESCE(builds.finished_at, excluded.finished_at)`,
      params: [
        buildId,
        params.evaluationId,
        params.projectId,
        params.jobsetId,
        group.attrPath,
        group.system,
        group.drvPath,
        group.nixName,
        toHydraNumericId(buildId),
        status,
        group.trustTier,
        group.priority,
        group.isCached ? 1 : 0,
        JSON.stringify(deps),
        now,
        now,
        finishedAt,
      ],
    });

    for (const output of group.outputs.values()) {
      groupStatements.push({
        // Resolve builds.id in SQL so concurrent expansions hitting ON CONFLICT keep the persisted FK target
        sql: `INSERT INTO build_outputs (id, build_id, name, out_path, nar_hash, nar_size)
          SELECT ?, b.id, ?, ?, ?, ?
          FROM builds b
          WHERE b.evaluation_id = ? AND b.drv_path = ?
          ON CONFLICT(build_id, name) DO UPDATE SET
            out_path = excluded.out_path,
            nar_hash = COALESCE(excluded.nar_hash, build_outputs.nar_hash),
            nar_size = COALESCE(excluded.nar_size, build_outputs.nar_size)`,
        params: [
          crypto.randomUUID(),
          output.name,
          output.outPath,
          output.narHash ?? null,
          output.narSize ?? null,
          params.evaluationId,
          group.drvPath,
        ],
      });
    }

    if (
      pendingBatch.length > 0 &&
      pendingBatch.length + groupStatements.length > maxBatchStatements
    ) {
      await db.batch(pendingBatch);
      pendingBatch = [];
    }
    pendingBatch.push(...groupStatements);
  }

  if (pendingBatch.length > 0) {
    await db.batch(pendingBatch);
  }
  return listBuildsForEvaluation(db, params.evaluationId);
}

const maxInClauseParams = 80;

async function attachBuildOutputs(db: SqlDatabase, rows: BuildRow[]): Promise<Build[]> {
  if (rows.length === 0) {
    return [];
  }
  const outputsByBuild = new Map<string, BuildOutput[]>();
  for (let offset = 0; offset < rows.length; offset += maxInClauseParams) {
    const batch = rows.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const outputRows = await db.all<BuildOutputRow>(
      `SELECT * FROM build_outputs WHERE build_id IN (${placeholders}) ORDER BY name ASC`,
      batch.map((row) => row.id),
    );
    for (const outputRow of outputRows) {
      const existing = outputsByBuild.get(outputRow.build_id) ?? [];
      existing.push(mapBuildOutput(outputRow));
      outputsByBuild.set(outputRow.build_id, existing);
    }
  }
  return rows.map((row) => mapBuild(row, outputsByBuild.get(row.id) ?? []));
}

export async function listBuildsForEvaluation(
  db: SqlDatabase,
  evaluationId: string,
): Promise<Build[]> {
  const rows = await db.all<BuildRow>(
    "SELECT * FROM builds WHERE evaluation_id = ? ORDER BY attr_path ASC, system ASC",
    [evaluationId],
  );
  return attachBuildOutputs(db, rows);
}

export async function getBuildById(db: SqlDatabase, buildId: string): Promise<Build | null> {
  const row = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [buildId]);
  if (!row) {
    return null;
  }
  const [build] = await attachBuildOutputs(db, [row]);
  return build ?? null;
}

export interface OnBuildTerminalResult {
  unblockedBuildIds: string[];
  dependencyFailedBuildIds: string[];
}

export async function onBuildTerminal(
  db: SqlDatabase,
  params: {
    buildId: string;
    status: BuildStatus;
    finishedAt?: number;
  },
): Promise<OnBuildTerminalResult> {
  if (!terminalStatusSet.has(params.status)) {
    throw new Error(`Expected terminal build status, received: ${params.status}`);
  }
  const now = params.finishedAt ?? Date.now();
  const target = await db.first<BuildRow>("SELECT * FROM builds WHERE id = ?", [params.buildId]);
  if (!target) {
    throw new Error(`Build not found: ${params.buildId}`);
  }

  const updateTarget = await db.run(
    `UPDATE builds
     SET status = ?, updated_at = ?, finished_at = ?
     WHERE id = ? AND status NOT IN ('cached', 'succeeded', 'failed_build', 'dependency_failed', 'aborted_infra', 'cancelled')`,
    [params.status, now, now, params.buildId],
  );
  // Reconcile dependents even when target was already terminal so a failed propagation batch retries cleanly
  const effectiveTargetStatus = updateTarget.changes === 1 ? params.status : target.status;
  if (!terminalStatusSet.has(effectiveTargetStatus)) {
    return { unblockedBuildIds: [], dependencyFailedBuildIds: [] };
  }

  const evalBuilds = await db.all<BuildRow>("SELECT * FROM builds WHERE evaluation_id = ?", [
    target.evaluation_id,
  ]);
  const statusByDrv = new Map<string, BuildStatus>();
  for (const row of evalBuilds) {
    statusByDrv.set(row.drv_path, row.id === params.buildId ? effectiveTargetStatus : row.status);
  }

  const pendingTransitions: Array<{ id: string; kind: "queued" | "dependency_failed" }> = [];
  const statements: SqlStatement[] = [];

  // Iterate until fixed point so cascading dependency_failed statuses propagate across the full DAG
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of evalBuilds) {
      const currentStatus = statusByDrv.get(row.drv_path);
      if (currentStatus !== "blocked" && currentStatus !== "queued") {
        continue;
      }
      const deps = JSON.parse(row.depends_on_drv_paths) as string[];
      if (deps.length === 0) {
        continue;
      }
      const anyFailed = deps.some((dep) => isBlockingFailureStatus(statusByDrv.get(dep)));
      if (anyFailed) {
        statusByDrv.set(row.drv_path, "dependency_failed");
        pendingTransitions.push({ id: row.id, kind: "dependency_failed" });
        statements.push({
          sql: "UPDATE builds SET status = 'dependency_failed', updated_at = ?, finished_at = ? WHERE id = ? AND status IN ('blocked', 'queued')",
          params: [now, now, row.id],
        });
        changed = true;
        continue;
      }
      if (currentStatus === "blocked") {
        const allSatisfied = deps.every((dep) => {
          const depStatus = statusByDrv.get(dep);
          return depStatus === undefined || depStatus === "succeeded" || depStatus === "cached";
        });
        if (allSatisfied) {
          statusByDrv.set(row.drv_path, "queued");
          pendingTransitions.push({ id: row.id, kind: "queued" });
          statements.push({
            sql: "UPDATE builds SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'blocked'",
            params: [now, row.id],
          });
          changed = true;
        }
      }
    }
  }

  const unblockedBuildIds: string[] = [];
  const dependencyFailedBuildIds: string[] = [];
  if (statements.length > 0) {
    const results = await db.batch(statements);
    for (let i = 0; i < pendingTransitions.length; i += 1) {
      if ((results[i]?.changes ?? 0) === 1) {
        const transition = pendingTransitions[i]!;
        if (transition.kind === "queued") {
          unblockedBuildIds.push(transition.id);
        } else {
          dependencyFailedBuildIds.push(transition.id);
        }
      }
    }
  }
  return { unblockedBuildIds, dependencyFailedBuildIds };
}

export async function releaseFailedBuildClaim(
  db: SqlDatabase,
  buildId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const result = await db.run(
    `UPDATE builds
     SET status = 'queued', current_attempt_id = NULL, updated_at = ?
     WHERE id = ?
       AND status = 'running'
       AND NOT EXISTS (
         SELECT 1 FROM attempts a
         WHERE a.build_id = builds.id AND a.status IN ('dispatched', 'running')
       )`,
    [nowMs, buildId],
  );
  return result.changes === 1;
}

export async function createAttempt(db: SqlDatabase, input: CreateAttemptInput): Promise<Attempt> {
  const now = Date.now();
  const baseId = input.id;
  for (let retry = 0; retry < 5; retry += 1) {
    const id = retry === 0 && baseId ? baseId : crypto.randomUUID();
    try {
      // Compute attempt_no inside the INSERT statement so concurrent callers cannot collide on a stale MAX read
      await db.batch([
        {
          sql: `INSERT INTO attempts (
            id, build_id, attempt_no, provider_id, runner_name, external_run_id,
            status, memory_mb_hint, disk_gb_hint, started_at, created_at
          ) SELECT ?, ?, COALESCE(MAX(attempt_no), 0) + 1, ?, ?, ?, 'dispatched', ?, ?, ?, ?
          FROM attempts WHERE build_id = ?`,
          params: [
            id,
            input.buildId,
            input.providerId ?? null,
            input.runnerName ?? null,
            input.externalRunId ?? null,
            input.memoryMbHint ?? null,
            input.diskGbHint ?? null,
            now,
            now,
            input.buildId,
          ],
        },
        {
          sql: "UPDATE builds SET current_attempt_id = ?, updated_at = ? WHERE id = ?",
          params: [id, now, input.buildId],
        },
      ]);
      const row = await db.first<AttemptRow>("SELECT * FROM attempts WHERE id = ?", [id]);
      if (!row) {
        throw new Error(`Attempt missing after insert: ${id}`);
      }
      return mapAttempt(row);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (retry < 4 && message.includes("UNIQUE constraint failed")) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Failed to allocate attempt_no for build ${input.buildId}`);
}

export async function recordAttemptHeartbeat(
  db: SqlDatabase,
  params: {
    attemptId: string;
    timestamp?: number;
    runnerName?: string;
  },
): Promise<boolean> {
  const now = params.timestamp ?? Date.now();
  const result = await db.run(
    `UPDATE attempts
     SET last_heartbeat_at = ?,
         status = CASE WHEN status = 'dispatched' THEN 'running' ELSE status END,
         runner_name = COALESCE(?, runner_name)
     WHERE id = ? AND status IN ('dispatched', 'running')`,
    [now, params.runnerName ?? null, params.attemptId],
  );
  return result.changes > 0;
}

export async function completeAttempt(
  db: SqlDatabase,
  input: CompleteAttemptInput,
): Promise<Attempt | null> {
  const now = input.finishedAt ?? Date.now();
  await db.run(
    `UPDATE attempts
     SET status = ?, failure_kind = ?, failure_message = ?, exit_code = ?, finished_at = ?
     WHERE id = ?`,
    [
      input.status,
      input.failureKind ?? null,
      input.failureMessage ?? null,
      input.exitCode ?? null,
      now,
      input.attemptId,
    ],
  );
  const row = await db.first<AttemptRow>("SELECT * FROM attempts WHERE id = ?", [input.attemptId]);
  return row ? mapAttempt(row) : null;
}

export async function listAttemptsForBuild(db: SqlDatabase, buildId: string): Promise<Attempt[]> {
  const rows = await db.all<AttemptRow>(
    "SELECT * FROM attempts WHERE build_id = ? ORDER BY attempt_no ASC",
    [buildId],
  );
  return rows.map(mapAttempt);
}

export async function getResourceLedgerEntry(
  db: SqlDatabase,
  projectId: string,
  attrPath: string,
  system: string,
): Promise<ResourceLedgerEntry | null> {
  const row = await db.first<ResourceLedgerRow>(
    "SELECT * FROM resource_ledger WHERE project_id = ? AND attr_path = ? AND system = ?",
    [projectId, attrPath, system],
  );
  return row ? mapResourceLedger(row) : null;
}

export async function escalateResourceLedger(
  db: SqlDatabase,
  input: EscalateResourceLedgerInput,
): Promise<ResourceLedgerEntry> {
  const now = Date.now();
  const inc = input.incrementEscalation === false ? 0 : 1;
  await db.run(
    `INSERT INTO resource_ledger (
      project_id, attr_path, system, min_memory_mb, min_disk_gb, min_timeout_sec,
      last_failure_kind, escalation_count, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, attr_path, system) DO UPDATE SET
      min_memory_mb = MAX(resource_ledger.min_memory_mb, excluded.min_memory_mb),
      min_disk_gb = MAX(resource_ledger.min_disk_gb, excluded.min_disk_gb),
      min_timeout_sec = MAX(resource_ledger.min_timeout_sec, excluded.min_timeout_sec),
      last_failure_kind = COALESCE(excluded.last_failure_kind, resource_ledger.last_failure_kind),
      escalation_count = resource_ledger.escalation_count + ?,
      updated_at = excluded.updated_at`,
    [
      input.projectId,
      input.attrPath,
      input.system,
      input.minMemoryMb ?? 0,
      input.minDiskGb ?? 0,
      input.minTimeoutSec ?? 0,
      input.lastFailureKind ?? null,
      inc,
      now,
      inc,
    ],
  );
  const entry = await getResourceLedgerEntry(db, input.projectId, input.attrPath, input.system);
  if (!entry) {
    throw new Error(
      `Resource ledger row missing after upsert: ${input.attrPath} (${input.system})`,
    );
  }
  return entry;
}

export async function appendLogChunk(db: SqlDatabase, input: AppendLogChunkInput): Promise<number> {
  const [chunkId] = await appendLogChunksBatch(db, [input]);
  return chunkId ?? 0;
}

export async function appendLogChunksBatch(
  db: SqlDatabase,
  inputs: readonly AppendLogChunkInput[],
): Promise<number[]> {
  if (inputs.length === 0) {
    return [];
  }
  const now = Date.now();
  const statements: SqlStatement[] = inputs.map((input) => {
    const payload = typeof input.payload === "string" ? encodeUtf8(input.payload) : input.payload;
    return {
      sql: `INSERT INTO log_chunks (build_id, attempt_id, stream, encoding, payload, byte_length, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [
        input.buildId,
        input.attemptId ?? null,
        input.stream ?? "stdout",
        input.encoding ?? "plain",
        payload,
        payload.byteLength,
        now,
      ],
    };
  });
  const results = await db.batch(statements);
  return results.map((result) => Number(result.lastInsertRowid ?? 0));
}

export async function getBuildLogBytes(db: SqlDatabase, buildId: string): Promise<number> {
  const row = await db.first<{ total: number }>(
    "SELECT COALESCE(SUM(byte_length), 0) AS total FROM log_chunks WHERE build_id = ?",
    [buildId],
  );
  return Number(row?.total ?? 0);
}

export async function getEvaluationLogBytes(
  db: SqlDatabase,
  evaluationId: string,
): Promise<number> {
  const row = await db.first<{ total: number }>(
    `SELECT COALESCE(SUM(l.byte_length), 0) AS total
     FROM log_chunks l
     JOIN builds b ON b.id = l.build_id
     WHERE b.evaluation_id = ?`,
    [evaluationId],
  );
  return Number(row?.total ?? 0);
}

export async function recordWebhookDelivery(
  db: SqlDatabase,
  params: {
    provider: string;
    deliveryId: string;
    eventName: string;
    receivedAtMs?: number;
  },
): Promise<boolean> {
  const result = await db.run(
    `INSERT OR IGNORE INTO webhook_deliveries (provider, delivery_id, event_name, received_at)
     VALUES (?, ?, ?, ?)`,
    [params.provider, params.deliveryId, params.eventName, params.receivedAtMs ?? Date.now()],
  );
  return result.changes > 0;
}

export async function gcWebhookDeliveriesBefore(
  db: SqlDatabase,
  params: {
    beforeReceivedAtMs: number;
    batchSize?: number;
  },
): Promise<number> {
  const batchSize = Math.min(Math.max(params.batchSize ?? 500, 1), 5000);
  const result = await db.run(
    `DELETE FROM webhook_deliveries WHERE (provider, delivery_id) IN (
      SELECT provider, delivery_id FROM webhook_deliveries WHERE received_at < ? ORDER BY received_at ASC LIMIT ?
    )`,
    [params.beforeReceivedAtMs, batchSize],
  );
  return result.changes;
}

export async function getGithubCheckRunIds(
  db: SqlDatabase,
  evaluationId: string,
  repoFullName: string,
): Promise<Map<string, number>> {
  const rows = await db.all<{ external_id: string; check_run_id: number }>(
    `SELECT external_id, check_run_id
     FROM github_check_runs
     WHERE evaluation_id = ? AND repo_full_name = ?`,
    [evaluationId, repoFullName],
  );
  return new Map(rows.map((row) => [row.external_id, row.check_run_id]));
}

export async function upsertGithubCheckRunId(
  db: SqlDatabase,
  params: {
    evaluationId: string;
    externalId: string;
    repoFullName: string;
    checkRunId: number;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO github_check_runs (evaluation_id, external_id, repo_full_name, check_run_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(evaluation_id, external_id) DO UPDATE SET
       repo_full_name = excluded.repo_full_name,
       check_run_id = excluded.check_run_id,
       updated_at = excluded.updated_at`,
    [params.evaluationId, params.externalId, params.repoFullName, params.checkRunId, Date.now()],
  );
}

export async function readLogChunks(
  db: SqlDatabase,
  params: {
    buildId: string;
    attemptId?: string;
    afterId?: number;
    limit?: number;
  },
): Promise<LogChunkRecord[]> {
  const afterId = params.afterId ?? 0;
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 1000);
  const rows = params.attemptId
    ? await db.all<LogChunkRow>(
        `SELECT * FROM log_chunks
         WHERE build_id = ? AND attempt_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
        [params.buildId, params.attemptId, afterId, limit],
      )
    : await db.all<LogChunkRow>(
        `SELECT * FROM log_chunks
         WHERE build_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
        [params.buildId, afterId, limit],
      );
  return rows.map(mapLogChunk);
}

export async function gcLogChunksBefore(
  db: SqlDatabase,
  params: {
    beforeCreatedAtMs?: number;
    upToId?: number;
    batchSize?: number;
  },
): Promise<number> {
  const batchSize = Math.min(Math.max(params.batchSize ?? 500, 1), 5000);
  if (params.upToId !== undefined) {
    const result = await db.run(
      `DELETE FROM log_chunks WHERE id IN (
        SELECT id FROM log_chunks WHERE id <= ? ORDER BY id ASC LIMIT ?
      )`,
      [params.upToId, batchSize],
    );
    return result.changes;
  }
  const cutoff = params.beforeCreatedAtMs ?? Date.now();
  const result = await db.run(
    `DELETE FROM log_chunks WHERE id IN (
      SELECT id FROM log_chunks WHERE created_at < ? ORDER BY id ASC LIMIT ?
    )`,
    [cutoff, batchSize],
  );
  return result.changes;
}

export async function getProviderCooldown(
  db: SqlDatabase,
  providerId: string,
): Promise<ProviderCooldownRecord | null> {
  const row = await db.first<ProviderCooldownRow>(
    "SELECT * FROM provider_cooldowns WHERE provider_id = ?",
    [providerId],
  );
  if (!row) {
    return null;
  }
  return {
    providerId: row.provider_id,
    reason: row.reason,
    cooldownUntil: row.cooldown_until,
    updatedAt: row.updated_at,
  };
}

export async function setProviderCooldown(
  db: SqlDatabase,
  params: {
    providerId: string;
    cooldownUntil: number;
    reason?: string | null;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO provider_cooldowns (provider_id, reason, cooldown_until, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider_id) DO UPDATE SET
       reason = excluded.reason,
       cooldown_until = excluded.cooldown_until,
       updated_at = excluded.updated_at`,
    [params.providerId, params.reason ?? null, params.cooldownUntil, Date.now()],
  );
}

export async function getCursor(db: SqlDatabase, name: string): Promise<string | null> {
  const row = await db.first<{ value: string }>("SELECT value FROM cursors WHERE name = ?", [name]);
  return row?.value ?? null;
}

export async function setCursor(db: SqlDatabase, name: string, value: string): Promise<void> {
  await db.run(
    `INSERT INTO cursors (name, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
    [name, value, Date.now()],
  );
}

export async function setEvaluationFlakeLock(
  db: SqlDatabase,
  evaluationId: string,
  flakeLock: string | null,
): Promise<void> {
  await db.run("UPDATE evaluations SET flake_lock = ? WHERE id = ?", [flakeLock, evaluationId]);
}

const hydraLegacyScanBatchSize = 500;
const maxHydraLegacyScanPages = 10;

async function resolveHydraEntityId(
  db: SqlDatabase,
  table: "evaluations" | "builds",
  idOrHydraId: string,
): Promise<string | null> {
  if (!isAsciiDigits(idOrHydraId)) {
    return idOrHydraId;
  }
  const numericId = Number(idOrHydraId);
  if (!Number.isSafeInteger(numericId) || numericId <= 0 || numericId > maxHydraNumericId) {
    return null;
  }
  const indexed = await db.all<{ id: string }>(
    `SELECT id FROM ${table} WHERE hydra_id = ? LIMIT 2`,
    [numericId],
  );
  if (indexed.length > 1) {
    throw new Error(`Ambiguous Hydra numeric id ${numericId} in ${table}`);
  }
  // Keep scanning legacy NULL rows (bounded) so indexed vs legacy collisions are also detected
  let matchedId: string | null = indexed[0]?.id ?? null;
  let matchedLegacy = false;
  let cursor = "";
  for (let page = 0; page < maxHydraLegacyScanPages; page += 1) {
    const legacyRows = await db.all<{ id: string }>(
      `SELECT id FROM ${table} WHERE hydra_id IS NULL AND id > ? ORDER BY id ASC LIMIT ?`,
      [cursor, hydraLegacyScanBatchSize],
    );
    if (legacyRows.length === 0) {
      break;
    }
    for (const row of legacyRows) {
      if (toHydraNumericId(row.id) === numericId) {
        if (matchedId !== null && matchedId !== row.id) {
          throw new Error(`Ambiguous Hydra numeric id ${numericId} in ${table}`);
        }
        matchedId = row.id;
        matchedLegacy = true;
      }
    }
    if (legacyRows.length < hydraLegacyScanBatchSize) {
      break;
    }
    cursor = legacyRows[legacyRows.length - 1]!.id;
  }
  if (matchedId !== null && matchedLegacy) {
    await db.run(`UPDATE ${table} SET hydra_id = ? WHERE id = ? AND hydra_id IS NULL`, [
      numericId,
      matchedId,
    ]);
  }
  return matchedId;
}

export async function resolveEvaluationId(
  db: SqlDatabase,
  idOrHydraId: string,
): Promise<string | null> {
  return resolveHydraEntityId(db, "evaluations", idOrHydraId);
}

export async function resolveBuildId(db: SqlDatabase, idOrHydraId: string): Promise<string | null> {
  return resolveHydraEntityId(db, "builds", idOrHydraId);
}

export async function listSpindleSecrets(
  db: SqlDatabase,
  repoDid: string,
): Promise<SpindleSecretRecord[]> {
  const rows = await db.all<SpindleSecretRow>(
    `SELECT repo_did, secret_key, ciphertext, iv, created_by, created_at
     FROM spindle_secrets
     WHERE repo_did = ?
     ORDER BY created_at ASC, secret_key ASC`,
    [repoDid],
  );
  return rows.map(mapSpindleSecret);
}

export async function upsertSpindleSecret(
  db: SqlDatabase,
  input: {
    repoDid: string;
    key: string;
    ciphertext: Uint8Array;
    iv: Uint8Array;
    createdBy: string;
    createdAt?: number;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO spindle_secrets (repo_did, secret_key, ciphertext, iv, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_did, secret_key) DO UPDATE SET
       ciphertext = excluded.ciphertext,
       iv = excluded.iv,
       created_by = excluded.created_by,
       created_at = excluded.created_at`,
    [
      input.repoDid,
      input.key,
      input.ciphertext,
      input.iv,
      input.createdBy,
      input.createdAt ?? Date.now(),
    ],
  );
}

export async function deleteSpindleSecret(
  db: SqlDatabase,
  repoDid: string,
  key: string,
): Promise<boolean> {
  const result = await db.run("DELETE FROM spindle_secrets WHERE repo_did = ? AND secret_key = ?", [
    repoDid,
    key,
  ]);
  return result.changes > 0;
}
