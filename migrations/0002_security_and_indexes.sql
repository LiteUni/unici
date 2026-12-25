ALTER TABLE evaluations ADD COLUMN oidc_repository_id TEXT;
ALTER TABLE evaluations ADD COLUMN oidc_run_id TEXT;
ALTER TABLE evaluations ADD COLUMN oidc_run_attempt TEXT;
ALTER TABLE evaluations ADD COLUMN oidc_sha TEXT;
ALTER TABLE evaluations ADD COLUMN oidc_ref TEXT;

CREATE TABLE IF NOT EXISTS github_check_runs (
  evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  check_run_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (evaluation_id, external_id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  provider TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, delivery_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received_at ON webhook_deliveries(received_at);
CREATE INDEX IF NOT EXISTS idx_evaluations_project_latest ON evaluations(project_id, created_at DESC, run_seq DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_evaluations_created_id ON evaluations(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_builds_jobset_status ON builds(jobset_id, status);
