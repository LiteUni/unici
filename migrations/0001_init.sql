PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  forge TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  visibility TEXT NOT NULL DEFAULT 'public',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobsets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  branch TEXT,
  flake_ref TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  hidden INTEGER NOT NULL DEFAULT 0,
  check_interval_sec INTEGER NOT NULL DEFAULT 300,
  scheduling_shares INTEGER NOT NULL DEFAULT 100,
  keep_nr INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, name)
);

CREATE INDEX IF NOT EXISTS idx_jobsets_project ON jobsets(project_id);

CREATE TABLE IF NOT EXISTS evaluations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  jobset_id TEXT NOT NULL REFERENCES jobsets(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  run_seq INTEGER NOT NULL DEFAULT 1,
  git_ref TEXT,
  flake_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  trust_tier TEXT NOT NULL DEFAULT 'trusted_only',
  eval_error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, commit_sha, run_seq)
);

CREATE INDEX IF NOT EXISTS idx_evaluations_project_commit ON evaluations(project_id, commit_sha, run_seq DESC);
CREATE INDEX IF NOT EXISTS idx_evaluations_jobset_created ON evaluations(jobset_id, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_bindings (
  id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  repo_full_name TEXT,
  installation_id TEXT,
  check_suite_id TEXT,
  workflow_run_id TEXT,
  pr_number INTEGER,
  repo_did TEXT,
  repo_name TEXT,
  pipeline_id TEXT,
  pull_rkey TEXT,
  external_ref TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_eval_bindings_eval ON eval_bindings(evaluation_id);
CREATE INDEX IF NOT EXISTS idx_eval_bindings_github_run ON eval_bindings(platform, workflow_run_id);
CREATE INDEX IF NOT EXISTS idx_eval_bindings_tangled_pipeline ON eval_bindings(platform, pipeline_id);

CREATE TABLE IF NOT EXISTS builds (
  id TEXT PRIMARY KEY,
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  jobset_id TEXT NOT NULL REFERENCES jobsets(id) ON DELETE CASCADE,
  attr_path TEXT NOT NULL,
  system TEXT NOT NULL,
  drv_path TEXT NOT NULL,
  nix_name TEXT NOT NULL,
  status TEXT NOT NULL,
  trust_tier TEXT NOT NULL DEFAULT 'trusted_only',
  priority INTEGER NOT NULL DEFAULT 100,
  is_cached INTEGER NOT NULL DEFAULT 0,
  depends_on_drv_paths TEXT NOT NULL DEFAULT '[]',
  current_attempt_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE(evaluation_id, drv_path)
);

CREATE INDEX IF NOT EXISTS idx_builds_eval_status ON builds(evaluation_id, status);
CREATE INDEX IF NOT EXISTS idx_builds_eval_system_attr ON builds(evaluation_id, system, attr_path);
CREATE INDEX IF NOT EXISTS idx_builds_project_status ON builds(project_id, status);
CREATE INDEX IF NOT EXISTS idx_builds_drv_path ON builds(drv_path);

CREATE TABLE IF NOT EXISTS build_outputs (
  id TEXT PRIMARY KEY,
  build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  out_path TEXT NOT NULL,
  nar_hash TEXT,
  nar_size INTEGER,
  UNIQUE(build_id, name)
);

CREATE INDEX IF NOT EXISTS idx_build_outputs_build ON build_outputs(build_id);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  provider_id TEXT,
  runner_name TEXT,
  external_run_id TEXT,
  status TEXT NOT NULL,
  failure_kind TEXT,
  failure_message TEXT,
  exit_code INTEGER,
  memory_mb_hint INTEGER,
  disk_gb_hint INTEGER,
  started_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER,
  finished_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(build_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS idx_attempts_build ON attempts(build_id, attempt_no DESC);
CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status, last_heartbeat_at);

CREATE TABLE IF NOT EXISTS log_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES attempts(id) ON DELETE CASCADE,
  stream TEXT NOT NULL DEFAULT 'stdout',
  encoding TEXT NOT NULL DEFAULT 'plain',
  payload BLOB NOT NULL,
  byte_length INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_log_chunks_build_id ON log_chunks(build_id, id);
CREATE INDEX IF NOT EXISTS idx_log_chunks_attempt_id ON log_chunks(attempt_id, id);
CREATE INDEX IF NOT EXISTS idx_log_chunks_created_at ON log_chunks(created_at, id);

CREATE TABLE IF NOT EXISTS resource_ledger (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  attr_path TEXT NOT NULL,
  system TEXT NOT NULL,
  min_memory_mb INTEGER NOT NULL DEFAULT 0,
  min_disk_gb INTEGER NOT NULL DEFAULT 0,
  min_timeout_sec INTEGER NOT NULL DEFAULT 0,
  last_failure_kind TEXT,
  escalation_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, attr_path, system)
);

CREATE TABLE IF NOT EXISTS cursors (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_cooldowns (
  provider_id TEXT PRIMARY KEY,
  reason TEXT,
  cooldown_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
