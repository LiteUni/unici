import type { SqlDatabase } from "../database.ts";
import { mapSpindleSecret, type SpindleSecretRecord, type SpindleSecretRow } from "../mappers.ts";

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
