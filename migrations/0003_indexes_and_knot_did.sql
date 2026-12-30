ALTER TABLE projects ADD COLUMN knot_did TEXT;

CREATE INDEX IF NOT EXISTS idx_eval_bindings_github_pr
  ON eval_bindings(platform, pr_number);
CREATE INDEX IF NOT EXISTS idx_evaluations_project_ref_created
  ON evaluations(project_id, git_ref, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_builds_jobset_attr
  ON builds(jobset_id, attr_path);
