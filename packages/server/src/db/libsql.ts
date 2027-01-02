import {
  BatchCond,
  openHttp,
  parseLibsqlUrl,
  type InValue,
  type Row,
  type StmtResult,
  type Value,
} from "@libsql/hrana-client";
import type { SqlDatabase, SqlParam, SqlRunResult, SqlStatement } from "./database.ts";

export interface LibsqlDatabaseOptions {
  url: string;
  authToken?: string | null;
  fetch?: typeof fetch;
}

function validateAndResolveLibsqlUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid LIBSQL_URL");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(
      "LIBSQL_URL must not contain embedded credentials; pass LIBSQL_AUTH_TOKEN instead",
    );
  }
  if (parsed.searchParams.has("authToken")) {
    throw new Error(
      "LIBSQL_URL must not include an authToken query parameter; pass LIBSQL_AUTH_TOKEN instead",
    );
  }
  const resolved = parseLibsqlUrl(rawUrl);
  if (!resolved.hranaHttpUrl) {
    throw new Error("LIBSQL_URL must resolve to an HTTP(S) Hrana endpoint");
  }
  return resolved.hranaHttpUrl;
}

function toHranaValue(param: SqlParam): InValue {
  if (param === null) {
    return null;
  }
  return param;
}

function normalizeRowValue(value: Value): unknown {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return value;
}

function rowToObject<T>(columnNames: Array<string | undefined>, row: Row): T {
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < columnNames.length; i += 1) {
    const name = columnNames[i];
    if (name !== undefined) {
      obj[name] = normalizeRowValue(row[i] ?? null);
    }
  }
  return obj as T;
}

export interface LibsqlDatabase extends SqlDatabase {
  close(): void;
}

export function createLibsqlDatabase(options: LibsqlDatabaseOptions): LibsqlDatabase {
  const httpUrl = validateAndResolveLibsqlUrl(options.url);
  const client = openHttp(httpUrl, options.authToken ?? undefined, options.fetch);

  return {
    close(): void {
      client.close();
    },
    async exec(sql: string): Promise<void> {
      const stream = client.openStream();
      try {
        await stream.sequence(sql);
      } finally {
        stream.close();
      }
    },
    async run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult> {
      const stream = client.openStream();
      try {
        const result = await stream.run([sql, (params ?? []).map(toHranaValue)]);
        return {
          changes: result.affectedRowCount,
          lastInsertRowid: result.lastInsertRowid ?? null,
        };
      } finally {
        stream.close();
      }
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T | null> {
      const stream = client.openStream();
      try {
        const result = await stream.queryRow([sql, (params ?? []).map(toHranaValue)]);
        if (!result.row) {
          return null;
        }
        return rowToObject<T>(result.columnNames, result.row);
      } finally {
        stream.close();
      }
    },
    async all<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T[]> {
      const stream = client.openStream();
      try {
        const result = await stream.query([sql, (params ?? []).map(toHranaValue)]);
        return result.rows.map((row) => rowToObject<T>(result.columnNames, row));
      } finally {
        stream.close();
      }
    },
    async batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) {
        return [];
      }
      const stream = client.openStream();
      try {
        const batch = stream.batch();
        // Queue all step promises before execute() and guard each step with BatchCond.ok so partial failures roll back atomically
        const beginStep = batch.step();
        const beginPromise = beginStep.run("BEGIN IMMEDIATE");
        let prevStep = beginStep;
        const pending: Array<Promise<StmtResult | undefined>> = [];
        for (const statement of statements) {
          const step = batch.step().condition(BatchCond.ok(prevStep));
          pending.push(step.run([statement.sql, (statement.params ?? []).map(toHranaValue)]));
          prevStep = step;
        }
        const commitStep = batch.step().condition(BatchCond.ok(prevStep));
        const commitPromise = commitStep.run("COMMIT");
        const rollbackStep = batch
          .step()
          .condition(
            BatchCond.and(batch, [
              BatchCond.ok(beginStep),
              BatchCond.not(BatchCond.ok(commitStep)),
            ]),
          );
        const rollbackPromise = rollbackStep.run("ROLLBACK");

        await batch.execute();
        await rollbackPromise.catch(() => undefined);
        await beginPromise;
        const settled = await Promise.all(pending);
        await commitPromise;
        return settled.map((result) => ({
          changes: result?.affectedRowCount ?? 0,
          lastInsertRowid: result?.lastInsertRowid ?? null,
        }));
      } finally {
        stream.close();
      }
    },
  };
}
