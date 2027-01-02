import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, runMaintenance, type AppDeps } from "../../app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../../config/config.ts";
import type { SqlDatabase } from "../../db/database.ts";
import { createLibsqlDatabase } from "../../db/libsql.ts";
import { createNodeSqliteDatabase, runMigrations } from "../../db/node-sqlite.ts";
import { InMemoryLogStreamHub } from "../../do/log-stream.ts";
import { createDidResolver } from "../../facades/spindle/auth.ts";
import {
  createSpindleJetstreamEventHandler,
  startJetstreamLoop,
  type JetstreamLoopHandle,
  type JetstreamLoopOptions,
} from "../../facades/spindle/jetstream.ts";
import { createSafeHttpsFetch, maxGeneralFetchBytes, maxPinnedFetchBytes } from "./safe-fetch.ts";
import {
  createNodeStaticAssetLoader,
  defaultStaticDir,
  isStaticAssetPath,
} from "./static-files.ts";
import {
  attachNodeWebSocketSession,
  createNodeLogStreamUpgrade,
  encodeWsCloseFrame,
  getNodeUpgradePlan,
  isValidWebSocketKey,
  maxWsBufferedBytes,
  writeHttpRejection,
} from "./ws-framing.ts";

const defaultMaintenanceIntervalMs = 15 * 60 * 1000;
const defaultMigrationsDir = resolve(
  fileURLToPath(new URL("../../../../../migrations", import.meta.url)),
);

export interface NodeServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  libsqlUrl?: string;
  publicUrl?: string;
  env?: ServerRuntimeEnv;
  migrationsDir?: string;
  staticDir?: string;
  maintenanceIntervalMs?: number;
  registerSignals?: boolean;
  signal?: AbortSignal;
  appOverrides?: Partial<Omit<AppDeps, "db" | "config">>;
  onJetstreamEvent?: JetstreamLoopOptions["onEvent"];
  onListening?: (info: { host: string; port: number }) => void;
  onError?: (error: unknown) => void;
}

export interface NodeServerHandle {
  host: string;
  port: number;
  logStreamHub: InMemoryLogStreamHub;
  close: () => Promise<void>;
  closed: Promise<void>;
}

function buildEffectiveEnv(options: NodeServerOptions): ServerRuntimeEnv {
  const base: ServerRuntimeEnv = { ...(options.env ?? process.env) };
  if (options.dbPath !== undefined) {
    base.UNICI_SQLITE_PATH = options.dbPath;
    base.UNICI_DB_KIND = "sqlite";
  }
  if (options.libsqlUrl !== undefined) {
    base.LIBSQL_URL = options.libsqlUrl;
    base.UNICI_DB_KIND = "libsql";
  }
  if (options.publicUrl !== undefined) {
    base.UNICI_PUBLIC_BASE_URL = options.publicUrl;
  }
  return base;
}

export async function startNodeServer(options: NodeServerOptions = {}): Promise<NodeServerHandle> {
  const env = buildEffectiveEnv(options);
  const envRecord = env as Readonly<Record<string, string | undefined>>;
  const config = loadServerConfig(env);
  const host = options.host ?? envRecord.UNICI_HOST ?? "127.0.0.1";
  const rawPort = options.port ?? Number(envRecord.UNICI_PORT ?? "8787");
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`Invalid port number: ${rawPort}`);
  }
  const onError = options.onError ?? ((error) => console.error(error));

  let db: SqlDatabase;
  let closeDb: () => void;
  if (config.database.kind === "libsql" && config.database.url) {
    const libsql = createLibsqlDatabase({
      url: config.database.url,
      authToken: config.database.authToken,
    });
    db = libsql;
    closeDb = () => libsql.close();
  } else {
    const sqlite = createNodeSqliteDatabase(config.database.sqlitePath ?? "./unici.db");
    db = sqlite;
    closeDb = () => sqlite.close();
  }

  await runMigrations(db, options.migrationsDir ?? defaultMigrationsDir);

  const staticAssets = createNodeStaticAssetLoader(options.staticDir ?? defaultStaticDir);
  const logStreamHub = new InMemoryLogStreamHub();
  const resolveDidKeys = createDidResolver({
    plcDirectoryUrl: config.spindle.plcDirectoryUrl,
    fetchImpl: createSafeHttpsFetch(maxPinnedFetchBytes),
  });
  const app = createApp({
    db,
    config,
    envLookup: (name) => envRecord[name],
    logStreamHub,
    logStreamUpgrade: createNodeLogStreamUpgrade(),
    resolveDidKeys,
    fetchImpl: createSafeHttpsFetch(maxGeneralFetchBytes),
    loadSpaHtml: () => staticAssets.readText("/index.html"),
    onError,
    ...options.appOverrides,
  });

  const handleFetch = async (request: Request): Promise<Response> => {
    if (request.method === "GET" || request.method === "HEAD") {
      const { pathname } = new URL(request.url);
      if (isStaticAssetPath(pathname)) {
        const assetResponse = await staticAssets.serveAsset(request, pathname);
        if (assetResponse !== null) {
          return assetResponse;
        }
      }
    }
    return app.fetch(request);
  };

  let jetstreamHandle: JetstreamLoopHandle | null = null;
  if (config.spindle.enabled) {
    jetstreamHandle = startJetstreamLoop({
      db,
      endpoint: config.spindle.jetstreamUrl,
      onEvent: options.onJetstreamEvent ?? createSpindleJetstreamEventHandler({ db }),
      onError,
    });
  }

  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? defaultMaintenanceIntervalMs;
  const maintenanceTimer =
    maintenanceIntervalMs > 0
      ? setInterval(() => {
          void runMaintenance({ db }).catch(onError);
        }, maintenanceIntervalMs)
      : null;
  maintenanceTimer?.unref();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  let isShuttingDown = false;
  const pendingUpgradeSockets = new Set<Duplex>();
  const activeWsSockets = new Set<Duplex>();
  const server = await new Promise<ReturnType<typeof serve> & { resolvedPort: number }>(
    (resolveServer, rejectServer) => {
      const instance = serve(
        {
          fetch: handleFetch,
          hostname: host,
          port: rawPort,
        },
        (info) => {
          options.onListening?.({ host, port: info.port });
          resolveServer(Object.assign(instance, { resolvedPort: info.port }));
        },
      );
      instance.on("upgrade", (req, socket, head) => {
        if (isShuttingDown) {
          socket.destroy();
          return;
        }
        pendingUpgradeSockets.add(socket);
        const dropPending = () => {
          pendingUpgradeSockets.delete(socket);
        };
        socket.once("close", dropPending);
        socket.once("error", dropPending);
        void (async () => {
          try {
            const headers = new Headers();
            for (const [name, value] of Object.entries(req.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) {
                  headers.append(name, item);
                }
              } else if (typeof value === "string") {
                headers.set(name, value);
              }
            }
            const requestUrl = new URL(
              req.url ?? "/",
              `http://${req.headers.host ?? `${host}:${instance.address() && typeof instance.address() === "object" ? (instance.address() as { port: number }).port : rawPort}`}`,
            );
            const upgradeRequest = new Request(requestUrl.toString(), {
              method: "GET",
              headers,
            });
            const response = await app.fetch(upgradeRequest);
            socket.off("close", dropPending);
            socket.off("error", dropPending);
            pendingUpgradeSockets.delete(socket);
            if (isShuttingDown || socket.destroyed || !socket.writable) {
              socket.destroy();
              return;
            }
            const plan = getNodeUpgradePlan(response);
            if (response.status !== 101 || !plan) {
              await writeHttpRejection(socket, response);
              return;
            }
            const wsKey = req.headers["sec-websocket-key"];
            if (!isValidWebSocketKey(wsKey)) {
              await writeHttpRejection(
                socket,
                Response.json(
                  { error: "InvalidRequest", message: "Missing or invalid Sec-WebSocket-Key" },
                  { status: 400 },
                ),
              );
              return;
            }
            attachNodeWebSocketSession({
              socket,
              head: Buffer.from(head),
              key: wsKey.trim(),
              plan,
              db,
              logStreamHub,
              activeSockets: activeWsSockets,
              isShuttingDown: () => isShuttingDown,
            });
          } catch (error) {
            socket.off("close", dropPending);
            socket.off("error", dropPending);
            pendingUpgradeSockets.delete(socket);
            onError(error);
            if (!socket.destroyed) {
              socket.destroy();
            }
          }
        })();
      });
      instance.once("error", rejectServer);
    },
  );

  let closing: Promise<void> | null = null;
  const onSignal = () => {
    void close();
  };
  const onAbort = () => {
    void close();
  };

  const close = (): Promise<void> => {
    if (closing) {
      return closing;
    }
    closing = (async () => {
      if (options.registerSignals !== false) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      options.signal?.removeEventListener("abort", onAbort);
      if (maintenanceTimer !== null) {
        clearInterval(maintenanceTimer);
      }
      isShuttingDown = true;
      for (const socket of pendingUpgradeSockets) {
        socket.destroy();
      }
      pendingUpgradeSockets.clear();
      if (jetstreamHandle !== null) {
        await jetstreamHandle.stop();
      }
      for (const socket of activeWsSockets) {
        if (socket.destroyed || !socket.writable) {
          continue;
        }
        if (socket.writableLength > maxWsBufferedBytes) {
          socket.destroy();
        } else {
          socket.write(encodeWsCloseFrame(1001, "server shutting down"));
          socket.end();
        }
      }
      activeWsSockets.clear();
      await new Promise<void>((resolveStop, rejectStop) => {
        server.close((error) => {
          if (error) {
            rejectStop(error);
            return;
          }
          resolveStop();
        });
      });
      closeDb();
      resolveClosed();
    })();
    return closing;
  };

  if (options.registerSignals !== false) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    host,
    port: server.resolvedPort,
    logStreamHub,
    close,
    closed,
  };
}
