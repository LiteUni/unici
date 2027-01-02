import * as v from "valibot";
import { decodeBase64Url } from "@unici/shared";
import { parseNixLogLine, renderNixLogEvent } from "@unici/shared";
import {
  BatchLogReporter,
  maxLogChunkBytes,
  normalizeHttpUrl,
  postJsonWithRetry,
  splitIntoUtf8Chunks,
  utf8ByteLength,
} from "@unici/shared";
import type { LogPostTarget, LogStreamName } from "@unici/shared";

export const maxEventsPerBatch = 100;
// Stay conservatively under the server's 2 MiB maxEventsBodyBytes limit after JSON overhead
export const maxEventsBatchBytes = 1_500_000;
const oidcRefreshSkewSec = 60;
const actBuildType = 105;
const textDecoder = new TextDecoder();

export function sliceEventBatches(
  events: readonly Record<string, unknown>[],
  maxCount = maxEventsPerBatch,
  maxBytes = maxEventsBatchBytes,
): Record<string, unknown>[][] {
  const batches: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let currentBytes = 64;
  for (const event of events) {
    const eventBytes = utf8ByteLength(JSON.stringify(event)) + 1;
    if (
      current.length > 0 &&
      (current.length >= maxCount || currentBytes + eventBytes > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 64;
    }
    current.push(event);
    currentBytes += eventBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

const oidcTokenResponseSchema = v.object({
  value: v.pipe(v.string(), v.minLength(1)),
});

const jwtExpSchema = v.looseObject({
  exp: v.optional(v.number()),
});

export interface TrackedDrvEvent {
  drvPath: string;
  status: "running" | "succeeded" | "failed_build";
  stream: "system";
  timestamp: number;
  failureMessage?: string;
}

export function extractStoreDrvPath(text: string): string | null {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf("/nix/store/", searchFrom);
    if (start < 0) {
      return null;
    }
    const end = text.indexOf(".drv", start + "/nix/store/".length);
    if (end < 0) {
      return null;
    }
    const candidate = text.slice(start, end + 4);
    let valid = candidate.length > "/nix/store/.drv".length;
    for (let i = 0; i < candidate.length && valid; i += 1) {
      const ch = candidate[i] ?? "";
      if (ch <= " " || ch === "'" || ch === '"' || ch === ")" || ch === ":") {
        valid = false;
      }
    }
    if (valid) {
      return candidate;
    }
    searchFrom = start + "/nix/store/".length;
  }
  return null;
}

export class NixActivityTracker {
  private readonly activeDrvById = new Map<number, string>();
  private readonly terminalDrvs = new Set<string>();
  private readonly pendingSucceededDrvs = new Set<string>();

  onLine(rawLine: string, timestamp: number): { drvPath?: string; events: TrackedDrvEvent[] } {
    const parsed = parseNixLogLine(rawLine);
    if (parsed.kind !== "event") {
      return { events: [] };
    }
    const { event } = parsed;
    if (event.action === "start") {
      if (event.type !== actBuildType) {
        return { events: [] };
      }
      const field0 = event.fields[0];
      const drvPath =
        typeof field0 === "string" && field0.startsWith("/nix/store/") && field0.endsWith(".drv")
          ? field0
          : event.text
            ? extractStoreDrvPath(event.text)
            : null;
      if (!drvPath) {
        return { events: [] };
      }
      this.activeDrvById.set(event.id, drvPath);
      this.terminalDrvs.delete(drvPath);
      this.pendingSucceededDrvs.delete(drvPath);
      return {
        drvPath,
        events: [{ drvPath, status: "running", stream: "system", timestamp }],
      };
    }
    if (event.action === "result") {
      const drvPath = this.activeDrvById.get(event.id);
      return drvPath !== undefined ? { drvPath, events: [] } : { events: [] };
    }
    if (event.action === "stop") {
      const drvPath = this.activeDrvById.get(event.id);
      if (drvPath === undefined) {
        return { events: [] };
      }
      this.activeDrvById.delete(event.id);
      if (!this.terminalDrvs.has(drvPath)) {
        this.pendingSucceededDrvs.add(drvPath);
      }
      return { drvPath, events: [] };
    }
    // Defer stop->succeeded until finish() so interleaved parallel builds can emit failure msgs without premature commits
    const lowerMsg = event.msg.toLowerCase();
    const isFailureMsg = lowerMsg.includes("failed") || lowerMsg.includes("cannot build");
    const msgDrvPath = isFailureMsg ? extractStoreDrvPath(event.msg) : null;
    if (msgDrvPath === null) {
      return { events: [] };
    }
    this.pendingSucceededDrvs.delete(msgDrvPath);
    this.activeDrvById.forEach((drv, id) => {
      if (drv === msgDrvPath) {
        this.activeDrvById.delete(id);
      }
    });
    if (!this.terminalDrvs.has(msgDrvPath)) {
      this.terminalDrvs.add(msgDrvPath);
      return {
        drvPath: msgDrvPath,
        events: [
          {
            drvPath: msgDrvPath,
            status: "failed_build",
            stream: "system",
            timestamp,
            failureMessage: event.msg,
          },
        ],
      };
    }
    return { drvPath: msgDrvPath, events: [] };
  }

  finish(timestamp: number): TrackedDrvEvent[] {
    const events: TrackedDrvEvent[] = [];
    for (const pendingDrv of this.pendingSucceededDrvs) {
      this.terminalDrvs.add(pendingDrv);
      events.push({ drvPath: pendingDrv, status: "succeeded", stream: "system", timestamp });
    }
    this.pendingSucceededDrvs.clear();
    return events;
  }
}

function decodeJwtExpSec(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const decoded = JSON.parse(textDecoder.decode(decodeBase64Url(parts[1]))) as unknown;
    const parsed = v.safeParse(jwtExpSchema, decoded);
    return parsed.success && typeof parsed.output.exp === "number" ? parsed.output.exp : null;
  } catch {
    return null;
  }
}

export async function fetchActionsOidcToken(params: {
  requestUrl: string | undefined;
  requestToken: string | undefined;
  audience: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  if (!params.requestUrl || !params.requestToken) {
    throw new Error(
      "Missing GitHub Actions OIDC environment (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN); ensure permissions include id-token: write",
    );
  }
  const base = normalizeHttpUrl(params.requestUrl, "ACTIONS_ID_TOKEN_REQUEST_URL");
  const url = new URL(base);
  url.searchParams.set("audience", params.audience);
  const fetchImpl = params.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    redirect: "manual",
    headers: {
      authorization: `Bearer ${params.requestToken}`,
      accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch GitHub Actions OIDC token: HTTP ${response.status}`);
  }
  const parsed = v.parse(oidcTokenResponseSchema, await response.json());
  return parsed.value;
}

class OidcTokenCache {
  private token: string | null = null;
  private expiresAtSec: number | null = null;
  private readonly params: {
    requestUrl: string | undefined;
    requestToken: string | undefined;
    audience: string;
    fetchImpl: typeof fetch;
    now: () => number;
  };

  constructor(params: {
    requestUrl: string | undefined;
    requestToken: string | undefined;
    audience: string;
    fetchImpl: typeof fetch;
    now: () => number;
  }) {
    this.params = params;
  }

  async getToken(forceRefresh = false): Promise<string> {
    const nowSec = Math.floor(this.params.now() / 1000);
    if (
      !forceRefresh &&
      this.token !== null &&
      (this.expiresAtSec === null || this.expiresAtSec - nowSec > oidcRefreshSkewSec)
    ) {
      return this.token;
    }
    const fresh = await fetchActionsOidcToken({
      requestUrl: this.params.requestUrl,
      requestToken: this.params.requestToken,
      audience: this.params.audience,
      fetchImpl: this.params.fetchImpl,
    });
    this.token = fresh;
    this.expiresAtSec = decodeJwtExpSec(fresh);
    return fresh;
  }
}

export interface TeeLogOptions {
  serverUrl?: string;
  evaluationId?: string;
  buildId?: string;
  drvPath?: string;
  attemptId?: string;
  token?: string;
  oidc?: boolean;
  oidcAudience?: string;
  env?: Readonly<Record<string, string | undefined>>;
  mode?: "ingest" | "attempt";
  stream?: LogStreamName;
  chunkBytes?: number;
  flushIntervalMs?: number;
}

export interface TeeLogDeps {
  input?: AsyncIterable<Uint8Array | string>;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function buildTarget(options: TeeLogOptions): LogPostTarget | undefined {
  if (!options.serverUrl) {
    return undefined;
  }
  const serverUrl = normalizeHttpUrl(options.serverUrl);
  if (!options.token) {
    throw new Error("A bearer or claim token is required when --server is set");
  }
  const mode = options.mode ?? (options.evaluationId ? "ingest" : "attempt");
  if (mode === "ingest") {
    if (!options.evaluationId) {
      throw new Error("--evaluation-id is required in ingest mode");
    }
    return {
      kind: "ingest",
      serverUrl,
      evaluationId: options.evaluationId,
      token: options.token,
      buildId: options.buildId,
      drvPath: options.drvPath,
      attemptId: options.attemptId,
    };
  }
  return {
    kind: "attempt",
    serverUrl,
    token: options.token,
  };
}

async function postOidcEventBatch(params: {
  serverUrl: string;
  evaluationId: string;
  events: readonly Record<string, unknown>[];
  tokenCache: OidcTokenCache;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  if (params.events.length === 0) {
    return;
  }
  for (const slice of sliceEventBatches(params.events)) {
    let bearerToken = await params.tokenCache.getToken(false);
    let response = await postJsonWithRetry({
      url: `${params.serverUrl}/api/v1/ingest/events`,
      bearerToken,
      body: { evaluationId: params.evaluationId, events: slice },
      fetchImpl: params.fetchImpl,
      sleep: params.sleep,
    });
    if (response.status === 401) {
      bearerToken = await params.tokenCache.getToken(true);
      response = await postJsonWithRetry({
        url: `${params.serverUrl}/api/v1/ingest/events`,
        bearerToken,
        body: { evaluationId: params.evaluationId, events: slice },
        fetchImpl: params.fetchImpl,
        sleep: params.sleep,
      });
    }
    if (!response.ok) {
      throw new Error(`Failed to upload ingest events: HTTP ${response.status}`);
    }
  }
}

async function runOidcStreamingTeeLog(
  options: TeeLogOptions,
  deps: TeeLogDeps,
): Promise<{ tailText: string }> {
  const env = options.env ?? process.env;
  const serverUrl = normalizeHttpUrl(options.serverUrl ?? "");
  const evaluationId = options.evaluationId ?? env.UNICI_EVAL_ID;
  if (!evaluationId) {
    throw new Error("--evaluation-id (or UNICI_EVAL_ID) is required when --oidc is enabled");
  }
  const writeStdout = deps.writeStdout ?? ((text) => process.stdout.write(text));
  const writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
  const input = deps.input ?? process.stdin;
  const stream = options.stream ?? "stdout";
  const chunkLimit = Math.min(options.chunkBytes ?? maxLogChunkBytes, maxLogChunkBytes);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const tokenCache = new OidcTokenCache({
    requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    audience: options.oidcAudience ?? serverUrl,
    fetchImpl,
    now,
  });

  const tracker = new NixActivityTracker();
  const pendingEvents: Record<string, unknown>[] = [];
  let pendingBytes = 0;
  let activeKey = "";
  let activeDrvPath: string | undefined = options.drvPath;
  let activeBuffer = "";
  let activeBytes = 0;
  let remainder = "";
  let tailText = "";

  const pushPendingEvent = (event: Record<string, unknown>) => {
    pendingEvents.push(event);
    pendingBytes += utf8ByteLength(JSON.stringify(event)) + 1;
  };

  const commitBuffer = () => {
    if (activeBuffer.length === 0) {
      return;
    }
    const event: Record<string, unknown> = {
      stream,
      chunk: activeBuffer,
      timestamp: now(),
    };
    if (options.buildId !== undefined) {
      event.buildId = options.buildId;
    }
    if (activeDrvPath !== undefined) {
      event.drvPath = activeDrvPath;
    }
    if (options.attemptId !== undefined) {
      event.attemptId = options.attemptId;
    }
    pushPendingEvent(event);
    activeBuffer = "";
    activeBytes = 0;
  };

  const flushIntervalMs = options.flushIntervalMs ?? 2000;
  let flushChain: Promise<void> = Promise.resolve();
  let deferredFlushError: unknown = null;

  const flushEvents = async () => {
    commitBuffer();
    if (pendingEvents.length === 0) {
      await flushChain;
      return;
    }
    const batch = pendingEvents.splice(0, pendingEvents.length);
    pendingBytes = 0;
    const task = flushChain.then(async () => {
      await postOidcEventBatch({
        serverUrl,
        evaluationId,
        events: batch,
        tokenCache,
        fetchImpl,
        sleep: deps.sleep,
      });
    });
    flushChain = task.catch(() => {});
    await task;
  };

  const flushTimer =
    flushIntervalMs > 0
      ? setInterval(() => {
          void flushEvents().catch((error) => {
            if (deferredFlushError === null) {
              deferredFlushError = error;
            }
          });
        }, flushIntervalMs)
      : null;
  flushTimer?.unref?.();

  const emitRawChunkPieces = (text: string, lineDrvPath: string | undefined, timestamp: number) => {
    for (const piece of splitIntoUtf8Chunks(text, chunkLimit)) {
      const event: Record<string, unknown> = { stream, chunk: piece, timestamp };
      if (options.buildId !== undefined) {
        event.buildId = options.buildId;
      }
      if (lineDrvPath !== undefined) {
        event.drvPath = lineDrvPath;
      }
      if (options.attemptId !== undefined) {
        event.attemptId = options.attemptId;
      }
      pushPendingEvent(event);
    }
  };

  const handleLine = (rawLine: string) => {
    const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const timestamp = now();
    const parsed = parseNixLogLine(trimmed);
    const rendered =
      parsed.kind === "event"
        ? renderNixLogEvent(parsed.event)
        : parsed.kind === "text"
          ? parsed.text
          : parsed.raw;
    if (rendered.length > 0) {
      const lineOut = `${rendered}\n`;
      if (stream === "stderr") {
        writeStderr(lineOut);
      } else {
        writeStdout(lineOut);
      }
      tailText += lineOut;
      if (tailText.length > maxLogChunkBytes) {
        tailText = tailText.slice(tailText.length - maxLogChunkBytes);
      }
    }

    const tracked = tracker.onLine(trimmed, timestamp);
    const lineDrvPath = tracked.drvPath ?? options.drvPath;
    const wireLine = `${trimmed}\n`;
    const wireBytes = utf8ByteLength(wireLine);
    const nextKey = lineDrvPath ?? "";
    if (nextKey !== activeKey || activeBytes + wireBytes > chunkLimit) {
      commitBuffer();
      activeKey = nextKey;
      activeDrvPath = lineDrvPath;
    }
    if (wireBytes > chunkLimit) {
      emitRawChunkPieces(wireLine, lineDrvPath, timestamp);
    } else {
      activeBuffer += wireLine;
      activeBytes += wireBytes;
    }
    for (const statusEvent of tracked.events) {
      commitBuffer();
      const event: Record<string, unknown> = { ...statusEvent };
      if (options.attemptId !== undefined) {
        event.attemptId = options.attemptId;
      }
      pushPendingEvent(event);
    }
  };

  const decoder = new TextDecoder();
  try {
    for await (const chunk of input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const combined = remainder + text;
      const lines = combined.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
      // Flush oversized newline-free remainders immediately so buffering stays bounded to chunkLimit
      if (utf8ByteLength(remainder) > chunkLimit) {
        commitBuffer();
        const pieces = splitIntoUtf8Chunks(remainder, chunkLimit);
        const tailPiece = pieces.pop() ?? "";
        for (const piece of pieces) {
          emitRawChunkPieces(piece, options.drvPath, now());
        }
        remainder = tailPiece;
      }
      if (pendingEvents.length >= maxEventsPerBatch || pendingBytes >= maxEventsBatchBytes) {
        await flushEvents();
      }
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      remainder += trailing;
    }
    if (remainder.length > 0) {
      handleLine(remainder);
      remainder = "";
    }
    for (const finalEvent of tracker.finish(now())) {
      commitBuffer();
      const event: Record<string, unknown> = { ...finalEvent };
      if (options.attemptId !== undefined) {
        event.attemptId = options.attemptId;
      }
      pushPendingEvent(event);
    }
  } finally {
    if (flushTimer !== null) {
      clearInterval(flushTimer);
    }
    await flushEvents();
  }
  if (deferredFlushError !== null) {
    throw deferredFlushError;
  }
  return { tailText };
}

export async function runTeeLogCommand(
  options: TeeLogOptions,
  deps: TeeLogDeps = {},
): Promise<{ tailText: string }> {
  if (options.oidc && options.serverUrl) {
    return runOidcStreamingTeeLog(options, deps);
  }
  const writeStdout = deps.writeStdout ?? ((text) => process.stdout.write(text));
  const writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
  const input = deps.input ?? process.stdin;
  const stream = options.stream ?? "stdout";
  const target = buildTarget(options);

  const reporter = new BatchLogReporter({
    target,
    maxChunkBytes: options.chunkBytes ?? maxLogChunkBytes,
    flushIntervalMs: options.flushIntervalMs,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    now: deps.now,
    onEcho: (text, lineStream) => {
      if (lineStream === "stderr") {
        writeStderr(text);
      } else {
        writeStdout(text);
      }
    },
    onError: (error) => {
      writeStderr(
        `unici tee-log warning: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });

  const decoder = new TextDecoder();
  reporter.startTimer();
  try {
    for await (const chunk of input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      reporter.pushText(text, stream);
      await reporter.flushIfReady();
    }
    const trailing = decoder.decode();
    if (trailing.length > 0) {
      reporter.pushText(trailing, stream);
    }
  } finally {
    await reporter.close();
  }
  return { tailText: reporter.getTailText() };
}
