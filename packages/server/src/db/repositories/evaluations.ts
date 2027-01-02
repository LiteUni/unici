import {
  isAsciiDigits,
  maxHydraNumericId,
  toHydraNumericId,
  type EvalBinding,
  type Evaluation,
  type TrustTier,
} from "@unici/shared";
import type { SqlDatabase } from "../database.ts";
import {
  mapEvalBinding,
  mapEvaluation,
  type EvalBindingRow,
  type EvaluationRow,
} from "../mappers.ts";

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
