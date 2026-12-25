import { DurableObject } from "cloudflare:workers";
import { createApp, runMaintenance } from "../server/app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../server/config/config.ts";
import { createD1Database, type D1DatabaseLike } from "../server/db/d1.ts";
import type { SqlDatabase } from "../server/db/database.ts";
import { createLibsqlDatabase, type LibsqlDatabase } from "../server/db/libsql.ts";
import {
  LogStreamDO as LogStreamHandler,
  createDurableObjectLogStreamHub,
  createDurableObjectLogStreamUpgrade,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
} from "../server/do/log-stream.ts";
import {
  createSpindleJetstreamEventHandler,
  drainJetstreamBurst,
  type JetstreamBurstOptions,
} from "../server/facades/spindle/jetstream.ts";

const scheduledJetstreamBudgetMs = 250;

export interface CloudflareWorkerEnv extends ServerRuntimeEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DB?: D1DatabaseLike;
  LOG_STREAM: DurableObjectNamespaceLike;
}

function openWorkerDatabase(env: CloudflareWorkerEnv): {
  db: SqlDatabase;
  close: () => void;
} {
  if (env.LIBSQL_URL && env.LIBSQL_URL.trim().length > 0) {
    const libsql: LibsqlDatabase = createLibsqlDatabase({
      url: env.LIBSQL_URL,
      authToken: env.LIBSQL_AUTH_TOKEN,
    });
    return { db: libsql, close: () => libsql.close() };
  }
  if (env.DB) {
    return { db: createD1Database(env.DB), close: () => {} };
  }
  throw new Error("Configure either D1 binding DB or LIBSQL_URL");
}

function buildEnvLookup(env: CloudflareWorkerEnv): (name: string) => string | undefined {
  const record = env as unknown as Readonly<Record<string, unknown>>;
  return (name) => {
    const value = record[name];
    return typeof value === "string" ? value : undefined;
  };
}

export class LogStreamDO extends DurableObject {
  private readonly handler: LogStreamHandler;

  constructor(ctx: DurableObjectState, env: CloudflareWorkerEnv) {
    super(ctx, env as unknown as Env);
    this.handler = new LogStreamHandler(ctx as unknown as DurableObjectStateLike, env);
  }

  override async fetch(request: Request): Promise<Response> {
    return this.handler.fetch(request);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.handler.webSocketMessage(ws, message);
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    await this.handler.webSocketClose(ws, code, reason, wasClean);
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await this.handler.webSocketError(ws, error);
  }
}

export async function runScheduled(
  env: CloudflareWorkerEnv,
  ctx: ExecutionContext,
  options?: { onJetstreamEvent?: JetstreamBurstOptions["onEvent"] },
): Promise<void> {
  const config = loadServerConfig(env);
  const { db, close } = openWorkerDatabase(env);
  const work = (async () => {
    try {
      if (config.spindle.enabled) {
        await drainJetstreamBurst({
          db,
          endpoint: config.spindle.jetstreamUrl,
          maxDurationMs: scheduledJetstreamBudgetMs,
          onEvent: options?.onJetstreamEvent ?? createSpindleJetstreamEventHandler({ db }),
          onError: (error) => {
            console.error(error);
          },
        });
      }
      await runMaintenance({ db });
    } finally {
      close();
    }
  })();
  ctx.waitUntil(work);
  await work;
}

export default {
  async fetch(
    request: Request,
    env: CloudflareWorkerEnv,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/styles.css" && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    const config = loadServerConfig(env);
    const { db, close } = openWorkerDatabase(env);
    try {
      const app = createApp({
        db,
        config,
        envLookup: buildEnvLookup(env),
        logStreamHub: createDurableObjectLogStreamHub(env.LOG_STREAM),
        logStreamUpgrade: createDurableObjectLogStreamUpgrade(env.LOG_STREAM),
        onError: (error) => {
          console.error(error);
        },
      });
      return await app.fetch(request);
    } finally {
      close();
    }
  },

  async scheduled(
    _controller: ScheduledController,
    env: CloudflareWorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    await runScheduled(env, ctx);
  },
};
