import { lookup as dnsLookup, type LookupOptions } from "node:dns";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, runMaintenance, type AppDeps } from "../server/app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../server/config/config.ts";
import { createLibsqlDatabase } from "../server/db/libsql.ts";
import { createNodeSqliteDatabase, runMigrations } from "../server/db/node-sqlite.ts";
import type { SqlDatabase } from "../server/db/database.ts";
import { InMemoryLogStreamHub } from "../server/do/log-stream.ts";
import { createDidResolver } from "../server/facades/spindle/auth.ts";
import {
  createSpindleJetstreamEventHandler,
  startJetstreamLoop,
  type JetstreamLoopHandle,
  type JetstreamLoopOptions,
} from "../server/facades/spindle/jetstream.ts";
import { isDisallowedExternalHost } from "../server/http/url.ts";

const maxPinnedFetchBytes = 256 * 1024;
const pinnedFetchTimeoutMs = 5_000;

export interface SafeDidLookupEntry {
  address: string;
  family: number;
}

export function createSafeDidLookup(
  resolver: typeof dnsLookup = dnsLookup,
): (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | SafeDidLookupEntry[],
    family?: number,
  ) => void,
) => void {
  return (hostname, options, callback) => {
    const wantAll = options.all === true;
    const lookupOpts: LookupOptions & { all: true } = { ...options, all: true };
    resolver(hostname, lookupOpts, (error, addresses) => {
      if (error) {
        callback(error, wantAll ? [] : "", 4);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        callback(new Error(`No DNS records found for ${hostname}`), wantAll ? [] : "", 4);
        return;
      }
      for (const entry of list) {
        if (isDisallowedExternalHost(entry.address)) {
          callback(new Error(`Blocked non-public address for ${hostname}`), wantAll ? [] : "", 4);
          return;
        }
      }
      if (wantAll) {
        callback(
          null,
          list.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      const chosen = list[0]!;
      callback(null, chosen.address, chosen.family);
    });
  };
}

// Validate resolved IPs inside the socket lookup callback to prevent TOCTOU DNS-rebinding SSRF
function createSafeDidFetch(): typeof fetch {
  const safeLookup = createSafeDidLookup();
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      throw new Error(`DID fetch must use https: ${parsed.protocol}`);
    }
    return new Promise<Response>((resolveResponse, rejectResponse) => {
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers[key] = value;
        });
      }
      const req = httpsRequest(
        parsed,
        {
          method: init?.method ?? "GET",
          headers,
          timeout: pinnedFetchTimeoutMs,
          lookup: safeLookup as NonNullable<Parameters<typeof httpsRequest>[1]>["lookup"],
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.resume();
            rejectResponse(new Error(`DID fetch redirect blocked: HTTP ${status}`));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxPinnedFetchBytes) {
              req.destroy(new Error(`DID document exceeds ${maxPinnedFetchBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) {
                  responseHeaders.append(key, item);
                }
              } else if (typeof value === "string") {
                responseHeaders.set(key, value);
              }
            }
            resolveResponse(
              new Response(Buffer.concat(chunks), {
                status,
                headers: responseHeaders,
              }),
            );
          });
          res.on("error", rejectResponse);
        },
      );
      if (init?.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error("DID fetch aborted"));
          return;
        }
        init.signal.addEventListener("abort", () => req.destroy(new Error("DID fetch aborted")), {
          once: true,
        });
      }
      req.on("timeout", () => req.destroy(new Error("DID fetch timed out")));
      req.on("error", rejectResponse);
      req.end();
    });
  };
}

const defaultMaintenanceIntervalMs = 15 * 60 * 1000;
const defaultStylesheetPath = resolve(
  fileURLToPath(new URL("../../public/styles.css", import.meta.url)),
);
const defaultMigrationsDir = resolve(fileURLToPath(new URL("../../migrations", import.meta.url)));

export interface NodeServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  libsqlUrl?: string;
  publicUrl?: string;
  env?: ServerRuntimeEnv;
  migrationsDir?: string;
  stylesheetPath?: string;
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

  const stylesheetPath = options.stylesheetPath ?? defaultStylesheetPath;
  let cachedCss: string | null | undefined;
  const loadStylesheet = async (): Promise<string | null> => {
    if (cachedCss !== undefined) {
      return cachedCss;
    }
    try {
      cachedCss = await readFile(stylesheetPath, "utf8");
    } catch {
      cachedCss = null;
    }
    return cachedCss;
  };

  const logStreamHub = new InMemoryLogStreamHub();
  const resolveDidKeys = createDidResolver({
    plcDirectoryUrl: config.spindle.plcDirectoryUrl,
    fetchImpl: createSafeDidFetch(),
  });
  const app = createApp({
    db,
    config,
    envLookup: (name) => envRecord[name],
    logStreamHub,
    resolveDidKeys,
    loadStylesheet,
    onError,
    ...options.appOverrides,
  });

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

  const server = await new Promise<ReturnType<typeof serve> & { resolvedPort: number }>(
    (resolveServer, rejectServer) => {
      const instance = serve(
        {
          fetch: app.fetch,
          hostname: host,
          port: rawPort,
        },
        (info) => {
          options.onListening?.({ host, port: info.port });
          resolveServer(Object.assign(instance, { resolvedPort: info.port }));
        },
      );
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
      if (jetstreamHandle !== null) {
        await jetstreamHandle.stop();
      }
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

const isEntryPoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  startNodeServer({
    onListening: ({ host, port }) => {
      console.log(`unici listening on http://${host}:${port}`);
    },
  }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
