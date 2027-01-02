import { createHash } from "node:crypto";
import { lookup as dnsLookup, type LookupOptions } from "node:dns";
import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { createApp, runMaintenance, type AppDeps } from "../server/app.ts";
import { loadServerConfig, type ServerRuntimeEnv } from "../server/config/config.ts";
import { createLibsqlDatabase } from "../server/db/libsql.ts";
import { createNodeSqliteDatabase, runMigrations } from "../server/db/node-sqlite.ts";
import type { SqlDatabase } from "../server/db/database.ts";
import {
  InMemoryLogStreamHub,
  encodeSpindleLogFramesToCbor,
  normalizeResponseProtocol,
  type LogStreamUpgradeHandler,
  type LogStreamUpgradeParams,
} from "../server/do/log-stream.ts";
import { createDidResolver } from "../server/facades/spindle/auth.ts";
import {
  createSpindleJetstreamEventHandler,
  startJetstreamLoop,
  type JetstreamLoopHandle,
  type JetstreamLoopOptions,
} from "../server/facades/spindle/jetstream.ts";
import { isDisallowedExternalHost } from "../server/http/url.ts";

const maxPinnedFetchBytes = 256 * 1024;
const maxGeneralFetchBytes = 4 * 1024 * 1024;
const pinnedFetchTimeoutMs = 5_000;
const wsAcceptMagic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const maxWsIncomingBytes = 64 * 1024;
const maxWsBufferedBytes = 4 * 1024 * 1024;
const maxWsCloseReasonBytes = 123;
const terminalEvalStatuses = new Set(["succeeded", "failed", "cancelled"]);
const wsTextEncoder = new TextEncoder();

const nodeUpgradePlans = new WeakMap<Response, LogStreamUpgradeParams>();

function encodeWsFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeWsCloseFrame(code: number, reason?: string): Buffer {
  let reasonBytes: Uint8Array = new Uint8Array(0);
  if (reason) {
    const encoded = wsTextEncoder.encode(reason);
    let end = Math.min(encoded.byteLength, maxWsCloseReasonBytes);
    // Avoid splitting a multi-byte UTF-8 sequence when truncating close reasons
    while (end > 0 && end < encoded.byteLength && (encoded[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    reasonBytes = encoded.subarray(0, end);
  }
  const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
  payload.writeUInt16BE(code, 0);
  payload.set(reasonBytes, 2);
  return encodeWsFrame(0x8, payload);
}

function createNodeLogStreamUpgrade(): LogStreamUpgradeHandler {
  return async (params) => {
    const response = new Response(null, { status: 200 });
    Object.defineProperty(response, "status", { value: 101 });
    const safeProtocol = normalizeResponseProtocol(params.responseProtocol);
    if (safeProtocol !== undefined) {
      response.headers.set("Sec-WebSocket-Protocol", safeProtocol);
    }
    nodeUpgradePlans.set(response, params);
    return response;
  };
}

function isValidWebSocketKey(raw: string | undefined): raw is string {
  if (!raw || raw.length !== 24 || !raw.endsWith("==")) {
    return false;
  }
  const decoded = Buffer.from(raw, "base64");
  return decoded.byteLength === 16 && decoded.toString("base64") === raw;
}

async function writeHttpRejection(socket: Duplex, response: Response): Promise<void> {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const body = Buffer.from(await response.arrayBuffer());
  const lines = [`HTTP/1.1 ${response.status} ${response.statusText || "Error"}`];
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "content-length" || lower === "transfer-encoding" || lower === "connection") {
      return;
    }
    lines.push(`${key}: ${value}`);
  });
  lines.push(`content-length: ${body.byteLength}`, "connection: close", "", "");
  socket.write(lines.join("\r\n"));
  if (body.byteLength > 0) {
    socket.write(body);
  }
  socket.end();
}

function attachNodeWebSocketSession(params: {
  socket: Duplex;
  head: Buffer;
  key: string;
  plan: LogStreamUpgradeParams;
  db: SqlDatabase;
  logStreamHub: InMemoryLogStreamHub;
  activeSockets: Set<Duplex>;
  isShuttingDown: () => boolean;
}): void {
  const { socket, head, key, plan, db, logStreamHub, activeSockets, isShuttingDown } = params;
  if (isShuttingDown() || socket.destroyed || !socket.writable) {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(`${key}${wsAcceptMagic}`).digest("base64");
  const safeProtocol = normalizeResponseProtocol(plan.responseProtocol);
  const headerLines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (safeProtocol !== undefined) {
    headerLines.push(`Sec-WebSocket-Protocol: ${safeProtocol}`);
  }
  headerLines.push("", "");
  socket.write(headerLines.join("\r\n"));

  activeSockets.add(socket);
  let closed = false;
  let unsubscribe: (() => void) | null = null;
  const teardown = (closeCode?: number, reason?: string, destroyImmediately = false) => {
    if (closed) {
      return;
    }
    closed = true;
    activeSockets.delete(socket);
    unsubscribe?.();
    unsubscribe = null;
    if (destroyImmediately) {
      socket.destroy();
      return;
    }
    if (!socket.destroyed && socket.writable) {
      if (closeCode !== undefined && socket.writableLength <= maxWsBufferedBytes) {
        socket.write(encodeWsCloseFrame(closeCode, reason));
      }
      socket.end();
    }
  };

  // Destroy slow subscribers once queued outgoing bytes hit the cap so memory stays bounded
  const writeBoundedFrame = (payload: Uint8Array, opcode = 0x2): boolean => {
    if (closed || socket.destroyed || !socket.writable) {
      teardown();
      return false;
    }
    const frame = encodeWsFrame(opcode, payload);
    if (socket.writableLength + frame.byteLength > maxWsBufferedBytes) {
      teardown(undefined, undefined, true);
      return false;
    }
    socket.write(frame);
    return true;
  };

  const frames =
    plan.backfillBinaryFrames ??
    plan.backfillFrames.flatMap((frame) => encodeSpindleLogFramesToCbor(frame));
  for (const payload of frames) {
    if (!writeBoundedFrame(payload)) {
      return;
    }
  }
  if (plan.isTerminal) {
    teardown(1000, "pipeline finished");
    return;
  }

  let drainingTail = plan.readMissedChunks !== undefined && plan.lastBackfillCursor !== undefined;
  let bufferedLiveBytes = 0;
  const bufferedLiveFrames: Uint8Array[] = [];

  unsubscribe = logStreamHub.subscribeBinary(
    plan.channelKey,
    (bytes) => {
      if (drainingTail) {
        if (bufferedLiveBytes + bytes.byteLength > maxWsBufferedBytes) {
          teardown(undefined, undefined, true);
          return;
        }
        bufferedLiveBytes += bytes.byteLength;
        bufferedLiveFrames.push(bytes);
        return;
      }
      writeBoundedFrame(bytes);
    },
    (reason) => teardown(1000, reason ?? "closed"),
  );

  // Re-read chunks written between backfill and subscribe, plus terminal status, without dropping live frames
  void (async () => {
    let tailOk = true;
    try {
      if (drainingTail && plan.readMissedChunks && plan.lastBackfillCursor !== undefined) {
        const missed = await plan.readMissedChunks(plan.lastBackfillCursor);
        for (const frame of missed) {
          if (!writeBoundedFrame(frame)) {
            tailOk = false;
            break;
          }
        }
      }
    } catch {
      tailOk = true;
    }
    drainingTail = false;
    if (!tailOk) {
      bufferedLiveFrames.length = 0;
      bufferedLiveBytes = 0;
      return;
    }
    for (const liveFrame of bufferedLiveFrames) {
      if (!writeBoundedFrame(liveFrame)) {
        bufferedLiveFrames.length = 0;
        bufferedLiveBytes = 0;
        return;
      }
    }
    bufferedLiveFrames.length = 0;
    bufferedLiveBytes = 0;
    const row = await db.first<{ status: string }>("SELECT status FROM evaluations WHERE id = ?", [
      plan.evaluationId,
    ]);
    if (row && terminalEvalStatuses.has(row.status)) {
      teardown(1000, "pipeline finished");
    }
  })().catch(() => {
    // Keep the live socket attached if the reconciliation query fails transiently
  });

  let pending: Buffer = Buffer.alloc(0);
  const consume = (chunk: Buffer) => {
    if (closed || chunk.byteLength === 0) {
      return;
    }
    if (pending.byteLength + chunk.byteLength > maxWsIncomingBytes + 14) {
      teardown(1009, "frame too large");
      return;
    }
    pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.byteLength >= 2) {
      const b0 = pending[0]!;
      const b1 = pending[1]!;
      const isFin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      if (!isMasked) {
        teardown(1002, "client frames must be masked");
        return;
      }
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (pending.byteLength < 4) {
          return;
        }
        len = pending.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (pending.byteLength < 10) {
          return;
        }
        const bigLen = pending.readBigUInt64BE(2);
        if (bigLen > BigInt(maxWsIncomingBytes)) {
          teardown(1009, "frame too large");
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!isFin || len > 125)) {
        teardown(1002, "invalid control frame");
        return;
      }
      if (len > maxWsIncomingBytes) {
        teardown(1009, "frame too large");
        return;
      }
      if (pending.byteLength < offset + 4 + len) {
        return;
      }
      const mask = pending.subarray(offset, offset + 4);
      const masked = pending.subarray(offset + 4, offset + 4 + len);
      pending = pending.subarray(offset + 4 + len);
      if (opcode === 0x9) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = masked[i]! ^ mask[i & 3]!;
        }
        if (!writeBoundedFrame(unmasked, 0xa)) {
          return;
        }
      } else if (opcode === 0x8) {
        teardown(1000, "closed");
        return;
      }
    }
  };

  socket.on("data", consume);
  socket.once("close", () => teardown());
  socket.once("end", () => teardown());
  socket.once("error", () => teardown());
  if (head.byteLength > 0) {
    consume(head);
  }
}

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
function createSafeHttpsFetch(maxResponseBytes = maxPinnedFetchBytes): typeof fetch {
  const safeLookup = createSafeDidLookup();
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      throw new Error(`Outbound fetch must use https: ${parsed.protocol}`);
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
            if (init?.redirect === "manual") {
              const redirectHeaders = new Headers();
              for (const [key, value] of Object.entries(res.headers)) {
                if (Array.isArray(value)) {
                  for (const item of value) {
                    redirectHeaders.append(key, item);
                  }
                } else if (typeof value === "string") {
                  redirectHeaders.set(key, value);
                }
              }
              resolveResponse(new Response(null, { status, headers: redirectHeaders }));
              return;
            }
            rejectResponse(new Error(`Outbound fetch redirect blocked: HTTP ${status}`));
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxResponseBytes) {
              req.destroy(new Error(`Outbound response exceeds ${maxResponseBytes} bytes`));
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
          req.destroy(new Error("Outbound fetch aborted"));
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => req.destroy(new Error("Outbound fetch aborted")),
          {
            once: true,
          },
        );
      }
      req.on("timeout", () => req.destroy(new Error("Outbound fetch timed out")));
      req.on("error", rejectResponse);
      const body = init?.body;
      if (typeof body === "string") {
        req.write(body);
      } else if (body instanceof ArrayBuffer) {
        req.write(new Uint8Array(body));
      } else if (ArrayBuffer.isView(body)) {
        req.write(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
      }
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

  let isShuttingDown = false;
  const pendingUpgradeSockets = new Set<Duplex>();
  const activeWsSockets = new Set<Duplex>();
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
            const plan = nodeUpgradePlans.get(response);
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
