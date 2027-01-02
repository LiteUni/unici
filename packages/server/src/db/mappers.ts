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
  LogStream,
  Project,
  ResourceLedgerEntry,
  TrustTier,
  Visibility,
} from "@unici/shared";

export interface ProjectRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  forge: ForgeKind;
  repo_url: string;
  default_branch: string;
  visibility: Visibility;
  enabled: number;
  knot_did?: string | null;
  repo_did?: string | null;
  default_branch_confirmed?: number;
  created_at: number;
  updated_at: number;
}

export interface JobsetRow {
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

export interface EvaluationRow {
  id: string;
  project_id: string;
  jobset_id: string;
  commit_sha: string;
  run_seq: number;
  git_ref: string | null;
  flake_ref: string | null;
  flake_lock?: string | null;
  hydra_id: number | null;
  status: EvaluationStatus;
  trust_tier: TrustTier;
  eval_error: string | null;
  started_at: number;
  finished_at: number | null;
  created_at: number;
}

export interface EvalBindingRow {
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

export interface BuildRow {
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

export interface BuildOutputRow {
  id: string;
  build_id: string;
  name: string;
  out_path: string;
  nar_hash: string | null;
  nar_size: number | null;
}

export interface AttemptRow {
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

export interface ResourceLedgerRow {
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

export interface LogChunkRow {
  id: number;
  build_id: string;
  attempt_id: string | null;
  stream: LogStream;
  encoding: string;
  payload: Uint8Array | ArrayBuffer;
  byte_length: number;
  created_at: number;
}

export interface ProviderCooldownRow {
  provider_id: string;
  reason: string | null;
  cooldown_until: number;
  updated_at: number;
}

export interface SpindleSecretRow {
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
  stream: LogStream;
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

function toUint8Array(value: Uint8Array | ArrayBuffer | number[]): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

export function mapProject(row: ProjectRow): Project {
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
    ...(row.knot_did !== undefined ? { knotDid: row.knot_did } : {}),
    ...(row.repo_did !== undefined ? { repoDid: row.repo_did } : {}),
    ...(row.default_branch_confirmed !== undefined
      ? { defaultBranchConfirmed: row.default_branch_confirmed === 1 }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapJobset(row: JobsetRow): Jobset {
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

export function mapEvaluation(row: EvaluationRow): Evaluation {
  return {
    id: row.id,
    projectId: row.project_id,
    jobsetId: row.jobset_id,
    commitSha: row.commit_sha,
    runSeq: row.run_seq,
    gitRef: row.git_ref,
    flakeRef: row.flake_ref,
    ...(row.flake_lock !== undefined ? { flakeLock: row.flake_lock } : {}),
    hydraId: row.hydra_id,
    status: row.status,
    trustTier: row.trust_tier,
    evalError: row.eval_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

export function mapEvalBinding(row: EvalBindingRow): EvalBinding {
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

export function mapBuildOutput(row: BuildOutputRow): BuildOutput {
  return {
    id: row.id,
    buildId: row.build_id,
    name: row.name,
    outPath: row.out_path,
    narHash: row.nar_hash,
    narSize: row.nar_size,
  };
}

export function mapBuild(row: BuildRow, outputs: BuildOutput[]): Build {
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

export function mapAttempt(row: AttemptRow): Attempt {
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

export function mapResourceLedger(row: ResourceLedgerRow): ResourceLedgerEntry {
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

export function mapLogChunk(row: LogChunkRow): LogChunkRecord {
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

export function mapProviderCooldown(row: ProviderCooldownRow): ProviderCooldownRecord {
  return {
    providerId: row.provider_id,
    reason: row.reason,
    cooldownUntil: row.cooldown_until,
    updatedAt: row.updated_at,
  };
}

export function mapSpindleSecret(row: SpindleSecretRow): SpindleSecretRecord {
  return {
    repoDid: row.repo_did,
    key: row.secret_key,
    ciphertext: toUint8Array(row.ciphertext),
    iv: toUint8Array(row.iv),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
