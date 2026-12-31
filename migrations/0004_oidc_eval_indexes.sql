CREATE INDEX IF NOT EXISTS idx_evaluations_oidc_binding
  ON evaluations(project_id, commit_sha, oidc_repository_id, oidc_run_id, oidc_run_attempt, oidc_sha, oidc_ref, run_seq DESC);

CREATE INDEX IF NOT EXISTS idx_evaluations_unbound_commit
  ON evaluations(project_id, commit_sha, run_seq DESC)
  WHERE oidc_run_id IS NULL;
