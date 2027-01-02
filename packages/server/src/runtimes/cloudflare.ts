import { DurableObject } from "cloudflare:workers";
import { createApp, runMaintenance } from "../app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../config/config.ts";
import { createD1Database, type D1DatabaseLike } from "../db/d1.ts";
import type { SqlDatabase } from "../db/database.ts";
import { createLibsqlDatabase, type LibsqlDatabase } from "../db/libsql.ts";
import {
  LogStreamDO as LogStreamHandler,
  createDurableObjectLogStreamHub,
  createDurableObjectLogStreamUpgrade,
  type DurableObjectNamespaceLike,
  type DurableObjectStateLike,
} from "../do/log-stream.ts";
import { createGitHubActionsJobHydrator } from "../facades/github-actions-logs.ts";
import {
  createGitHubAppTokenProvider,
  type GitHubAppTokenProvider,
} from "../facades/github-checks.ts";
import {
  createSpindleJetstreamEventHandler,
  drainJetstreamBurst,
  type JetstreamBurstOptions,
} from "../facades/spindle/jetstream.ts";
import { hasEncodedTraversal, isStaticAssetPath } from "./node/static-files.ts";

const scheduledJetstreamBudgetMs = 250;
// Reuse GitHub installation tokens and immutable repo file results across requests in the same isolate
const workerFlakeLockCache = new Map<string, string | null>();
const workerFallbackPolicyCache = new Map<string, string | null>();
const workerGitHubJobHydrator = createGitHubActionsJobHydrator();
let cachedTokenProvider: { key: string; provider: GitHubAppTokenProvider } | null = null;

function getWorkerGithubAppTokens(
  config: ReturnType<typeof loadServerConfig>,
): GitHubAppTokenProvider | undefined {
  if (!config.githubApp) {
    return undefined;
  }
  const key = `${config.githubApp.appId}\0${config.githubApp.privateKeyPem}`;
  if (cachedTokenProvider?.key === key) {
    return cachedTokenProvider.provider;
  }
  const provider = createGitHubAppTokenProvider({
    appId: config.githubApp.appId,
    privateKeyPem: config.githubApp.privateKeyPem,
  });
  cachedTokenProvider = { key, provider };
  return provider;
}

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
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      isStaticAssetPath(url.pathname) &&
      env.ASSETS
    ) {
      if (hasEncodedTraversal(url.pathname)) {
        return new Response("Bad request", {
          status: 400,
          headers: { "X-Content-Type-Options": "nosniff" },
        });
      }
      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      headers.set("X-Content-Type-Options", "nosniff");
      if (url.pathname.startsWith("/assets/") && assetResponse.ok) {
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
      }
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers,
      });
    }

    const config = loadServerConfig(env);
    const { db, close } = openWorkerDatabase(env);
    const pendingCloseGuards: Promise<unknown>[] = [];
    const deferDbClose = (promise: Promise<unknown>) => {
      const tracked = promise.catch((error) => {
        console.error(error);
      });
      pendingCloseGuards.push(tracked);
      ctx.waitUntil(tracked);
    };
    const scheduleBackground = (promise: Promise<unknown>) => {
      deferDbClose(promise);
    };
    const loadSpaHtml = env.ASSETS
      ? async () => {
          const assetResponse = await env.ASSETS!.fetch(
            new Request(new URL("/index.html", request.url)),
          );
          return assetResponse.ok ? assetResponse.text() : null;
        }
      : undefined;
    try {
      const app = createApp({
        db,
        config,
        envLookup: buildEnvLookup(env),
        githubAppTokens: getWorkerGithubAppTokens(config),
        gitHubJobHydrator: workerGitHubJobHydrator,
        flakeLockCache: workerFlakeLockCache,
        fallbackPolicyCache: workerFallbackPolicyCache,
        logStreamHub: createDurableObjectLogStreamHub(env.LOG_STREAM),
        logStreamUpgrade: createDurableObjectLogStreamUpgrade(env.LOG_STREAM),
        loadSpaHtml,
        scheduleBackground,
        deferDbClose,
        onError: (error) => {
          console.error(error);
        },
      });
      return await app.fetch(request);
    } finally {
      if (pendingCloseGuards.length === 0) {
        close();
      } else {
        ctx.waitUntil(Promise.allSettled(pendingCloseGuards).finally(close));
      }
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
