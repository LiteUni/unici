import type { SqlDatabase, SqlParam, SqlRunResult, SqlStatement } from "./database.ts";

export interface D1MetaLike {
  changes?: number;
  last_row_id?: number;
}

export interface D1ResultLike<T = unknown> {
  results?: T[];
  meta?: D1MetaLike;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

export interface D1DatabaseLike {
  exec(query: string): Promise<unknown>;
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]>;
}

function normalizeD1Param(param: SqlParam): unknown {
  if (typeof param === "bigint") {
    return Number(param);
  }
  if (param instanceof Uint8Array) {
    return param.slice().buffer;
  }
  return param;
}

function prepareD1(
  db: D1DatabaseLike,
  sql: string,
  params?: readonly SqlParam[],
): D1PreparedStatementLike {
  const stmt = db.prepare(sql);
  if (!params || params.length === 0) {
    return stmt;
  }
  return stmt.bind(...params.map(normalizeD1Param));
}

function toRunResult(meta: D1MetaLike | undefined): SqlRunResult {
  return {
    changes: meta?.changes ?? 0,
    lastInsertRowid: meta?.last_row_id ?? null,
  };
}

export function createD1Database(d1: D1DatabaseLike): SqlDatabase {
  return {
    async exec(sql: string): Promise<void> {
      await d1.exec(sql);
    },
    async run(sql: string, params?: readonly SqlParam[]): Promise<SqlRunResult> {
      const result = await prepareD1(d1, sql, params).run();
      return toRunResult(result.meta);
    },
    async first<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T | null> {
      return (await prepareD1(d1, sql, params).first<T>()) ?? null;
    },
    async all<T = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<T[]> {
      const result = await prepareD1(d1, sql, params).all<T>();
      return result.results ?? [];
    },
    async batch(statements: readonly SqlStatement[]): Promise<SqlRunResult[]> {
      if (statements.length === 0) {
        return [];
      }
      const prepared = statements.map((statement) =>
        prepareD1(d1, statement.sql, statement.params),
      );
      const results = await d1.batch(prepared);
      return results.map((result) => toRunResult(result.meta));
    },
  };
}
