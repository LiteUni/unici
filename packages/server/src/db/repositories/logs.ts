import { encodeUtf8 } from "@unici/shared";
import type { SqlDatabase, SqlStatement } from "../database.ts";
import { mapLogChunk, type LogChunkRecord, type LogChunkRow } from "../mappers.ts";

export interface AppendLogChunkInput {
  buildId: string;
  attemptId?: string | null;
  stream?: "stdout" | "stderr" | "system";
  encoding?: string;
  payload: Uint8Array | string;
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

const maxInClauseParams = 80;

export async function getBuildLogBytes(db: SqlDatabase, buildId: string): Promise<number> {
  const row = await db.first<{ total: number }>(
    "SELECT COALESCE(SUM(byte_length), 0) AS total FROM log_chunks WHERE build_id = ?",
    [buildId],
  );
  return Number(row?.total ?? 0);
}

export async function getBuildLogBytesBatch(
  db: SqlDatabase,
  buildIds: readonly string[],
): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (buildIds.length === 0) {
    return totals;
  }
  for (let offset = 0; offset < buildIds.length; offset += maxInClauseParams) {
    const batch = buildIds.slice(offset, offset + maxInClauseParams);
    const placeholders = batch.map(() => "?").join(", ");
    const rows = await db.all<{ build_id: string; total: number }>(
      `SELECT build_id, COALESCE(SUM(byte_length), 0) AS total
       FROM log_chunks
       WHERE build_id IN (${placeholders})
       GROUP BY build_id`,
      batch,
    );
    for (const id of batch) {
      totals.set(id, 0);
    }
    for (const row of rows) {
      totals.set(row.build_id, Number(row.total ?? 0));
    }
  }
  return totals;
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
