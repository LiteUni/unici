import type { Attempt, AttemptStatus, FailureKind, ResourceLedgerEntry } from "@unici/shared";
import type { SqlDatabase } from "../database.ts";
import {
  mapAttempt,
  mapProviderCooldown,
  mapResourceLedger,
  type AttemptRow,
  type ProviderCooldownRecord,
  type ProviderCooldownRow,
  type ResourceLedgerRow,
} from "../mappers.ts";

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

export async function getProviderCooldown(
  db: SqlDatabase,
  providerId: string,
): Promise<ProviderCooldownRecord | null> {
  const row = await db.first<ProviderCooldownRow>(
    "SELECT * FROM provider_cooldowns WHERE provider_id = ?",
    [providerId],
  );
  return row ? mapProviderCooldown(row) : null;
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
