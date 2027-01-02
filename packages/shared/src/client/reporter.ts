import { readBoundedBytes } from "../http/body.ts";
import { parseNixLogLine, renderNixLogEvent } from "../nix/log.ts";

export const maxLogChunkBytes = 64 * 1024;
export const defaultFlushIntervalMs = 2000;
export const defaultMaxRetries = 3;
export const defaultRetryBaseDelayMs = 250;

export type LogStreamName = "stdout" | "stderr" | "system";

export type LogPostTarget =
  | {
      kind: "ingest";
      serverUrl: string;
      evaluationId: string;
      token: string;
      buildId?: string;
      drvPath?: string;
      attemptId?: string;
    }
  | {
      kind: "attempt";
      serverUrl: string;
      token: string;
    };

export interface BatchLogReporterOptions {
  target?: LogPostTarget;
  maxChunkBytes?: number;
  maxTailBytes?: number;
  flushIntervalMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEcho?: (text: string, stream: LogStreamName) => void;
  onError?: (error: unknown) => void;
}

const textEncoder = new TextEncoder();

export function normalizeHttpUrl(rawUrl: string, label = "server URL"): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use http or https protocol`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  const normalized = parsed.toString();
  return parsed.search.length === 0 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function splitIntoUtf8Chunks(text: string, maxBytes = maxLogChunkBytes): string[] {
  if (text.length === 0) {
    return [];
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return [text];
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  // Iterate by Unicode code point so multi-byte sequences and surrogate pairs are never split
  for (const char of text) {
    const charBytes = utf8ByteLength(char);
    if (currentBytes + charBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += char;
    currentBytes += charBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function postJsonWithRetry(params: {
  url: string;
  body: unknown;
  bearerToken?: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Response> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const maxRetries = params.maxRetries ?? defaultMaxRetries;
  const retryBaseDelayMs = params.retryBaseDelayMs ?? defaultRetryBaseDelayMs;
  const sleep = params.sleep ?? defaultSleep;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (params.bearerToken !== undefined) {
    headers.authorization = `Bearer ${params.bearerToken}`;
  }
  const payload = JSON.stringify(params.body);

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchImpl(params.url, {
        method: "POST",
        headers,
        body: payload,
      });
      if (response.ok || !isRetryableStatus(response.status) || attempt === maxRetries) {
        return response;
      }
      lastError = new Error(`POST ${params.url} failed with HTTP ${response.status}`);
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }
      lastError = error;
    }
    await sleep(retryBaseDelayMs * 2 ** attempt);
  }
  throw lastError instanceof Error ? lastError : new Error(`POST ${params.url} failed`);
}

function trimTrailingNewline(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

const maxHttpErrorBodyBytes = 4 * 1024;
const maxHttpErrorDetailChars = 256;
const errorTextDecoder = new TextDecoder();

export async function formatHttpErrorMessage(prefix: string, response: Response): Promise<string> {
  let raw = "";
  try {
    const result = await readBoundedBytes(response, maxHttpErrorBodyBytes, "error response");
    if (result.ok) {
      raw = errorTextDecoder.decode(result.value);
    }
  } catch {
    raw = "";
  }
  let detail = "";
  const trimmed = raw.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === "string" && record.error.trim().length > 0) {
          detail = record.error.trim();
        } else if (typeof record.message === "string" && record.message.trim().length > 0) {
          detail = record.message.trim();
        }
      }
    } catch {
      detail = trimmed;
    }
  }
  const normalized = detail.replaceAll("\r", " ").replaceAll("\n", " ").trim();
  const truncated =
    normalized.length > maxHttpErrorDetailChars
      ? `${normalized.slice(0, maxHttpErrorDetailChars)}...`
      : normalized;
  return truncated.length > 0
    ? `${prefix}: HTTP ${response.status} (${truncated})`
    : `${prefix}: HTTP ${response.status}`;
}

export class BatchLogReporter {
  private readonly target: LogPostTarget | undefined;
  private readonly maxChunkBytes: number;
  private readonly maxTailBytes: number;
  private readonly flushIntervalMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly onEcho: ((text: string, stream: LogStreamName) => void) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;

  private pendingChunks: Array<{ stream: LogStreamName; text: string; bytes: number }> = [];
  private activeBufferStream: LogStreamName | null = null;
  private activeBufferText = "";
  private activeBufferBytes = 0;
  private lineRemainders: Record<LogStreamName, string> = {
    stdout: "",
    stderr: "",
    system: "",
  };
  private tailText = "";
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(options: BatchLogReporterOptions = {}) {
    this.target = options.target;
    this.maxChunkBytes = Math.min(options.maxChunkBytes ?? maxLogChunkBytes, maxLogChunkBytes);
    this.maxTailBytes = options.maxTailBytes ?? maxLogChunkBytes;
    this.flushIntervalMs = options.flushIntervalMs ?? defaultFlushIntervalMs;
    this.maxRetries = options.maxRetries ?? defaultMaxRetries;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? defaultRetryBaseDelayMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.onEcho = options.onEcho;
    this.onError = options.onError;
  }

  startTimer(): void {
    if (this.flushTimer !== null || this.target === undefined || this.flushIntervalMs <= 0) {
      return;
    }
    this.flushTimer = setInterval(() => {
      void this.flush().catch((error) => {
        this.onError?.(error);
      });
    }, this.flushIntervalMs);
    const timer = this.flushTimer as { unref?: () => void };
    timer.unref?.();
  }

  stopTimer(): void {
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  pushText(chunk: string, stream: LogStreamName = "stdout"): void {
    const combined = this.lineRemainders[stream] + chunk;
    const lines = combined.split("\n");
    this.lineRemainders[stream] = lines.pop() ?? "";
    for (const line of lines) {
      this.pushLine(trimTrailingNewline(line), stream);
    }
  }

  pushLine(rawLine: string, stream: LogStreamName = "stdout"): void {
    const parsed = parseNixLogLine(rawLine);
    const rendered =
      parsed.kind === "event"
        ? renderNixLogEvent(parsed.event)
        : parsed.kind === "text"
          ? parsed.text
          : parsed.raw;

    if (rendered.length > 0) {
      this.onEcho?.(`${rendered}\n`, stream);
      this.appendTail(`${rendered}\n`);
    }

    if (this.target === undefined) {
      return;
    }

    const wireLine = `${rawLine}\n`;
    const wireBytes = utf8ByteLength(wireLine);
    if (wireBytes > this.maxChunkBytes) {
      this.commitActiveBuffer();
      for (const piece of splitIntoUtf8Chunks(wireLine, this.maxChunkBytes)) {
        this.pendingChunks.push({ stream, text: piece, bytes: utf8ByteLength(piece) });
      }
      return;
    }

    if (
      this.activeBufferStream !== null &&
      (this.activeBufferStream !== stream ||
        this.activeBufferBytes + wireBytes > this.maxChunkBytes)
    ) {
      this.commitActiveBuffer();
    }
    this.activeBufferStream = stream;
    this.activeBufferText += wireLine;
    this.activeBufferBytes += wireBytes;
  }

  getTailText(): string {
    return this.tailText;
  }

  async flushIfReady(): Promise<void> {
    if (this.pendingChunks.length === 0 || this.target === undefined) {
      return;
    }
    await this.drainPendingChunks();
  }

  async flush(): Promise<void> {
    this.commitActiveBuffer();
    if (this.pendingChunks.length === 0 || this.target === undefined) {
      return;
    }
    await this.drainPendingChunks();
  }

  private async drainPendingChunks(): Promise<void> {
    const batch = this.pendingChunks;
    this.pendingChunks = [];

    // Serialize flushes so concurrent timer and manual calls preserve log chunk ordering
    const target = this.target;
    if (target === undefined) {
      return;
    }
    const task = this.flushChain.then(async () => {
      if (target.kind === "ingest") {
        await this.sendIngestBatch(target, batch);
        return;
      }
      for (const entry of batch) {
        await this.sendChunk(target, entry.stream, entry.text);
      }
    });
    this.flushChain = task.catch(() => {});
    await task;
  }

  private async sendIngestBatch(
    target: Extract<LogPostTarget, { kind: "ingest" }>,
    entries: ReadonlyArray<{ stream: LogStreamName; text: string; bytes: number }>,
  ): Promise<void> {
    const maxEvents = 100;
    const maxBytes = 1_500_000;
    let events: Record<string, unknown>[] = [];
    let batchBytes = 64;
    const flushBatch = async () => {
      if (events.length === 0) {
        return;
      }
      const response = await postJsonWithRetry({
        url: `${target.serverUrl}/api/v1/ingest/events`,
        bearerToken: target.token,
        body: {
          evaluationId: target.evaluationId,
          events,
        },
        fetchImpl: this.fetchImpl,
        maxRetries: this.maxRetries,
        retryBaseDelayMs: this.retryBaseDelayMs,
        sleep: this.sleep,
      });
      if (!response.ok) {
        throw new Error(
          await formatHttpErrorMessage("Failed to upload ingest log chunk", response),
        );
      }
      events = [];
      batchBytes = 64;
    };
    for (const entry of entries) {
      const event: Record<string, unknown> = {
        stream: entry.stream,
        chunk: entry.text,
        timestamp: this.now(),
      };
      if (target.buildId !== undefined) {
        event.buildId = target.buildId;
      }
      if (target.drvPath !== undefined) {
        event.drvPath = target.drvPath;
      }
      if (target.attemptId !== undefined) {
        event.attemptId = target.attemptId;
      }
      const eventBytes = utf8ByteLength(JSON.stringify(event)) + 1;
      if (events.length > 0 && (events.length >= maxEvents || batchBytes + eventBytes > maxBytes)) {
        await flushBatch();
      }
      events.push(event);
      batchBytes += eventBytes;
    }
    await flushBatch();
  }

  async close(): Promise<void> {
    this.stopTimer();
    const streams: readonly LogStreamName[] = ["stdout", "stderr", "system"];
    for (const stream of streams) {
      const remainder = this.lineRemainders[stream];
      if (remainder.length > 0) {
        this.lineRemainders[stream] = "";
        this.pushLine(trimTrailingNewline(remainder), stream);
      }
    }
    await this.flush();
  }

  private commitActiveBuffer(): void {
    if (this.activeBufferStream !== null && this.activeBufferText.length > 0) {
      this.pendingChunks.push({
        stream: this.activeBufferStream,
        text: this.activeBufferText,
        bytes: this.activeBufferBytes,
      });
      this.activeBufferStream = null;
      this.activeBufferText = "";
      this.activeBufferBytes = 0;
    }
  }

  private appendTail(renderedLine: string): void {
    this.tailText += renderedLine;
    if (this.tailText.length > this.maxTailBytes) {
      this.tailText = this.tailText.slice(this.tailText.length - this.maxTailBytes);
    }
  }

  private async sendChunk(
    target: Extract<LogPostTarget, { kind: "attempt" }>,
    stream: LogStreamName,
    chunk: string,
  ): Promise<void> {
    const timestamp = this.now();
    const response = await postJsonWithRetry({
      url: `${target.serverUrl}/api/v1/attempts/heartbeat`,
      body: {
        token: target.token,
        timestamp,
        logChunk: chunk,
        stream,
      },
      fetchImpl: this.fetchImpl,
      maxRetries: this.maxRetries,
      retryBaseDelayMs: this.retryBaseDelayMs,
      sleep: this.sleep,
    });
    if (!response.ok) {
      throw new Error(await formatHttpErrorMessage("Failed to upload attempt log chunk", response));
    }
  }
}
