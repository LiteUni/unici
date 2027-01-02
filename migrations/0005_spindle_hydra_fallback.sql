ALTER TABLE projects ADD COLUMN repo_did TEXT;
ALTER TABLE projects ADD COLUMN default_branch_confirmed INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_repo_did ON projects(repo_did) WHERE repo_did IS NOT NULL;

ALTER TABLE evaluations ADD COLUMN flake_lock TEXT;
ALTER TABLE evaluations ADD COLUMN hydra_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_evaluations_hydra_id ON evaluations(hydra_id) WHERE hydra_id IS NOT NULL;

ALTER TABLE builds ADD COLUMN hydra_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_builds_hydra_id ON builds(hydra_id) WHERE hydra_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS spindle_secrets (
  repo_did TEXT NOT NULL,
  secret_key TEXT NOT NULL,
  ciphertext BLOB NOT NULL,
  iv BLOB NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo_did, secret_key)
);

CREATE INDEX IF NOT EXISTS idx_spindle_secrets_repo ON spindle_secrets(repo_did, created_at ASC);
