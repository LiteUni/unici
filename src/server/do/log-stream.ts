import * as v from "valibot";
import { decodeBase64, encodeBase64 } from "../../shared/encoding.ts";
import type { SpindleLogFrame } from "../../shared/protocol.ts";
import { spindleLogFrameSchema } from "../../shared/protocol.ts";
import { encodeAtprotoEventFrame } from "../crypto/cbor.ts";

const allowedResponseProtocols = new Set(["tangled.token"]);
const defaultCborWorkflow = "nix-flake";

export function splitLogChunkLines(raw: string): string[] {
  if (raw.length === 0) {
    return [];
  }
  const stripped = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = stripped.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function normalizeSpindleStepOutcome(
  outcome: "success" | "failed" | "failure" | "cancelled" | undefined,
): "success" | "failed" | undefined {
  if (outcome === undefined) {
    return undefined;
  }
  return outcome === "success" ? "success" : "failed";
}

export function encodeSpindleLogFramesToCbor(
  frame: SpindleLogFrame,
  defaults?: { workflow?: string; step?: number },
): Uint8Array<ArrayBuffer>[] {
  const workflow = frame.workflow ?? defaults?.workflow ?? defaultCborWorkflow;
  const step = frame.step ?? defaults?.step ?? 1;
  if (frame.type === "data") {
    const stream = frame.stream === "stderr" ? "stderr" : "stdout";
    const time = new Date(frame.timestamp ?? Date.now()).toISOString();
    return splitLogChunkLines(frame.chunk).map((line) =>
      encodeAtprotoEventFrame(
        { op: 1, t: "#data" },
        {
          workflow,
          step,
          content: line,
          stream,
          time,
        },
      ),
    );
  }
  if (frame.state === "error") {
    return [
      encodeAtprotoEventFrame(
        { op: -1 },
        {
          error: "StreamError",
          message: frame.message ?? "stream error",
        },
      ),
    ];
  }
  const isEnd = frame.state === "eof";
  const outcome = isEnd ? normalizeSpindleStepOutcome(frame.outcome) : undefined;
  return [
    encodeAtprotoEventFrame(
      { op: 1, t: "#control" },
      {
        workflow,
        step,
        status: isEnd ? "end" : "start",
        kind: frame.kind ?? "system",
        content: frame.message ?? (isEnd ? "Step completed" : "Step started"),
        ...(frame.command ? { command: frame.command } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        time: new Date().toISOString(),
      },
    ),
  ];
}

export function encodeSpindleLogFrameToCbor(
  frame: SpindleLogFrame,
  defaults?: { workflow?: string; step?: number },
): Uint8Array<ArrayBuffer> {
  const frames = encodeSpindleLogFramesToCbor(frame, defaults);
  if (frames.length > 0) {
    return frames[0]!;
  }
  const workflow = frame.workflow ?? defaults?.workflow ?? defaultCborWorkflow;
  const step = frame.step ?? defaults?.step ?? 1;
  const timestamp = frame.type === "data" ? (frame.timestamp ?? Date.now()) : Date.now();
  return encodeAtprotoEventFrame(
    { op: 1, t: "#data" },
    {
      workflow,
      step,
      content: "",
      stream: "stdout",
      time: new Date(timestamp).toISOString(),
    },
  );
}

export interface LogStreamHub {
  broadcast(channelKey: string, frame: SpindleLogFrame): Promise<void>;
  broadcastBatch?(channelKey: string, frames: readonly SpindleLogFrame[]): Promise<void>;
  closeChannel(
    channelKey: string,
    reason?: string,
    options?: { notifyFrame?: boolean },
  ): Promise<void>;
}

export type LogStreamSubscriber = (frame: SpindleLogFrame) => void;
export type LogStreamBinarySubscriber = (bytes: Uint8Array<ArrayBuffer>) => void;
export type LogStreamCloseHandler = (reason?: string) => void;

export interface LogStreamUpgradeParams {
  request: Request;
  channelKey: string;
  evaluationId: string;
  backfillFrames: readonly SpindleLogFrame[];
  backfillBinaryFrames?: readonly Uint8Array[];
  lastBackfillCursor?: number;
  readMissedChunks?: (afterCursor: number) => Promise<Uint8Array<ArrayBuffer>[]>;
  isNowTerminal?: () => Promise<boolean>;
  responseProtocol?: string;
  isTerminal: boolean;
}

export type LogStreamUpgradeHandler = (params: LogStreamUpgradeParams) => Promise<Response>;

interface MemorySubscriber {
  onFrame?: LogStreamSubscriber | undefined;
  onBinary?: LogStreamBinarySubscriber | undefined;
  onClose?: LogStreamCloseHandler | undefined;
}

// Keeps subscribers attached across Attempt #1 -> Attempt #2 handoffs until closeChannel is called
export class InMemoryLogStreamHub implements LogStreamHub {
  private readonly channels = new Map<string, Set<MemorySubscriber>>();

  subscribe(
    channelKey: string,
    onFrame: LogStreamSubscriber,
    onClose?: LogStreamCloseHandler,
  ): () => void {
    return this.addSubscriber(channelKey, { onFrame, onClose });
  }

  subscribeBinary(
    channelKey: string,
    onBinary: LogStreamBinarySubscriber,
    onClose?: LogStreamCloseHandler,
  ): () => void {
    return this.addSubscriber(channelKey, { onBinary, onClose });
  }

  private addSubscriber(channelKey: string, entry: MemorySubscriber): () => void {
    let subscribers = this.channels.get(channelKey);
    if (!subscribers) {
      subscribers = new Set<MemorySubscriber>();
      this.channels.set(channelKey, subscribers);
    }
    subscribers.add(entry);
    return () => {
      const current = this.channels.get(channelKey);
      if (!current) {
        return;
      }
      current.delete(entry);
      if (current.size === 0) {
        this.channels.delete(channelKey);
      }
    };
  }

  async broadcast(channelKey: string, frame: SpindleLogFrame): Promise<void> {
    await this.broadcastBatch(channelKey, [frame]);
  }

  async broadcastBatch(channelKey: string, frames: readonly SpindleLogFrame[]): Promise<void> {
    const subscribers = this.channels.get(channelKey);
    if (!subscribers || frames.length === 0) {
      return;
    }
    let encodedByFrame: Uint8Array<ArrayBuffer>[][] | null = null;
    for (const entry of subscribers) {
      if (entry.onBinary) {
        encodedByFrame ??= frames.map((frame) => encodeSpindleLogFramesToCbor(frame));
      }
      for (let i = 0; i < frames.length; i += 1) {
        try {
          entry.onFrame?.(frames[i]!);
          if (entry.onBinary && encodedByFrame) {
            for (const bytes of encodedByFrame[i]!) {
              entry.onBinary(bytes);
            }
          }
        } catch {
          subscribers.delete(entry);
          break;
        }
      }
    }
    if (subscribers.size === 0) {
      this.channels.delete(channelKey);
    }
  }

  async closeChannel(
    channelKey: string,
    reason?: string,
    options?: { notifyFrame?: boolean },
  ): Promise<void> {
    const subscribers = this.channels.get(channelKey);
    if (!subscribers) {
      return;
    }
    this.channels.delete(channelKey);
    const notifyFrame = options?.notifyFrame ?? true;
    const eofFrame: SpindleLogFrame =
      reason === undefined
        ? { type: "control", state: "eof" }
        : { type: "control", state: "eof", message: reason };
    for (const entry of subscribers) {
      if (notifyFrame) {
        try {
          entry.onFrame?.(eofFrame);
        } catch {
          // Ignore broken listeners while draining channel close
        }
      }
      try {
        entry.onClose?.(reason);
      } catch {
        // Ignore broken close callbacks
      }
    }
  }

  subscriberCount(channelKey: string): number {
    return this.channels.get(channelKey)?.size ?? 0;
  }
}

export interface WebSocketLike {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketRequestResponsePairLike {
  readonly request: string;
  readonly response: string;
}

export interface DurableObjectStateLike {
  acceptWebSocket(ws: WebSocketLike, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocketLike[];
  setWebSocketAutoResponse(pair: WebSocketRequestResponsePairLike): void;
}

export interface DurableObjectStubLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface LogStreamRuntime {
  createWebSocketPair?: () => { 0: WebSocketLike; 1: WebSocketLike };
  createAutoResponsePair?: (request: string, response: string) => WebSocketRequestResponsePairLike;
  createUpgradeResponse?: (clientSocket: WebSocketLike, responseProtocol?: string) => Response;
}

const channelSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const subscriberTagPrefix = "sub:";

const publishPayloadSchema = v.object({
  channel: channelSchema,
  targetTag: v.optional(channelSchema),
  frame: v.optional(spindleLogFrameSchema),
  frames: v.optional(v.array(spindleLogFrameSchema)),
  binaryFramesBase64: v.optional(v.array(v.string())),
});

const closePayloadSchema = v.object({
  channel: channelSchema,
  targetTag: v.optional(channelSchema),
  reason: v.optional(v.pipe(v.string(), v.maxLength(120))),
  emitEof: v.optional(v.boolean(), false),
});

function defaultCreateWebSocketPair(): { 0: WebSocketLike; 1: WebSocketLike } {
  return new WebSocketPair();
}

function defaultCreateAutoResponsePair(
  request: string,
  response: string,
): WebSocketRequestResponsePairLike {
  return new WebSocketRequestResponsePair(request, response);
}

function defaultCreateUpgradeResponse(
  clientSocket: WebSocketLike,
  responseProtocol?: string,
): Response {
  const init: ResponseInit & { webSocket: WebSocket } = {
    status: 101,
    webSocket: clientSocket as WebSocket,
  };
  if (responseProtocol !== undefined) {
    init.headers = { "Sec-WebSocket-Protocol": responseProtocol };
  }
  return new Response(null, init);
}

function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("upgrade");
  return upgrade !== null && upgrade.toLowerCase() === "websocket";
}

function safeCloseSocket(socket: WebSocketLike, code: number, reason?: string): void {
  const normalizedCode =
    code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015 ? code : 1000;
  try {
    socket.close(normalizedCode, reason);
  } catch {
    // Ignore sockets that are already closed or torn down
  }
}

function jsonError(
  status: number,
  error: string,
  message: string,
  headers?: HeadersInit,
): Response {
  return Response.json({ error, message }, { status, headers });
}

export function normalizeResponseProtocol(raw: string | null | undefined): string | undefined {
  if (!raw || !allowedResponseProtocols.has(raw)) {
    return undefined;
  }
  return raw;
}

// Implements Cloudflare WebSocket Hibernation without top-level cloudflare:workers import so Node tests can run directly
export class LogStreamDO {
  private readonly ctx: DurableObjectStateLike;
  private readonly createWebSocketPair: () => { 0: WebSocketLike; 1: WebSocketLike };
  private readonly createUpgradeResponse: (
    clientSocket: WebSocketLike,
    responseProtocol?: string,
  ) => Response;

  constructor(ctx: DurableObjectStateLike, _env?: unknown, runtime?: LogStreamRuntime) {
    this.ctx = ctx;
    this.createWebSocketPair = runtime?.createWebSocketPair ?? defaultCreateWebSocketPair;
    this.createUpgradeResponse = runtime?.createUpgradeResponse ?? defaultCreateUpgradeResponse;
    const createPair = runtime?.createAutoResponsePair ?? defaultCreateAutoResponsePair;
    // Ping/pong auto-response keeps idle hibernated subscribers at zero duration billing
    this.ctx.setWebSocketAutoResponse(createPair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/subscribe") {
      if (request.method !== "GET") {
        return jsonError(405, "MethodNotAllowed", "Use GET for /subscribe");
      }
      return this.handleSubscribe(request, url);
    }
    if (url.pathname === "/publish") {
      if (request.method !== "POST") {
        return jsonError(405, "MethodNotAllowed", "Use POST for /publish");
      }
      return this.handlePublish(request);
    }
    if (url.pathname === "/close") {
      if (request.method !== "POST") {
        return jsonError(405, "MethodNotAllowed", "Use POST for /close");
      }
      return this.handleClose(request);
    }
    return jsonError(404, "NotFound", `Unknown route: ${url.pathname}`);
  }

  private handleSubscribe(request: Request, url: URL): Response {
    const channelResult = v.safeParse(channelSchema, url.searchParams.get("channel"));
    if (!channelResult.success) {
      return jsonError(
        400,
        "InvalidRequest",
        "Query parameter 'channel' must be a non-empty string",
      );
    }
    const rawSubscriber = url.searchParams.get("subscriber");
    const tags = [channelResult.output];
    if (rawSubscriber !== null) {
      const subResult = v.safeParse(channelSchema, rawSubscriber);
      if (!subResult.success) {
        return jsonError(400, "InvalidRequest", "Query parameter 'subscriber' is invalid");
      }
      tags.push(`${subscriberTagPrefix}${subResult.output}`);
    }
    if (!isWebSocketUpgrade(request)) {
      return jsonError(426, "UpgradeRequired", "WebSocket upgrade required", {
        upgrade: "websocket",
      });
    }
    const responseProtocol = normalizeResponseProtocol(url.searchParams.get("protocol"));
    const pair = this.createWebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, tags);
    return this.createUpgradeResponse(client, responseProtocol);
  }

  private async handlePublish(request: Request): Promise<Response> {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return jsonError(400, "InvalidJson", "Request body must be valid JSON");
    }
    const parsed = v.safeParse(publishPayloadSchema, rawBody);
    if (!parsed.success) {
      return jsonError(
        400,
        "InvalidRequest",
        parsed.issues[0]?.message ?? "Invalid publish payload",
      );
    }
    const serialized: Uint8Array<ArrayBuffer>[] = [];
    if (parsed.output.binaryFramesBase64 !== undefined) {
      for (const encoded of parsed.output.binaryFramesBase64) {
        try {
          serialized.push(decodeBase64(encoded));
        } catch {
          return jsonError(400, "InvalidRequest", "Invalid base64 entry in binaryFramesBase64");
        }
      }
    }
    if (parsed.output.frame !== undefined) {
      serialized.push(...encodeSpindleLogFramesToCbor(parsed.output.frame));
    }
    if (parsed.output.frames !== undefined) {
      for (const frame of parsed.output.frames) {
        serialized.push(...encodeSpindleLogFramesToCbor(frame));
      }
    }
    if (serialized.length === 0) {
      return jsonError(
        400,
        "InvalidRequest",
        "Provide 'frame', non-empty 'frames', or 'binaryFramesBase64'",
      );
    }
    const targetTag = parsed.output.targetTag ?? parsed.output.channel;
    const sockets = this.ctx.getWebSockets(targetTag);
    let delivered = 0;
    let failed = 0;

    for (const socket of sockets) {
      for (const payload of serialized) {
        try {
          socket.send(payload);
          delivered += 1;
        } catch {
          failed += 1;
          safeCloseSocket(socket, 1011, "send failed");
          break;
        }
      }
    }
    return Response.json({ delivered, failed, subscribers: sockets.length });
  }

  private async handleClose(request: Request): Promise<Response> {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return jsonError(400, "InvalidJson", "Request body must be valid JSON");
    }
    const parsed = v.safeParse(closePayloadSchema, rawBody);
    if (!parsed.success) {
      return jsonError(400, "InvalidRequest", parsed.issues[0]?.message ?? "Invalid close payload");
    }
    const targetTag = parsed.output.targetTag ?? parsed.output.channel;
    const sockets = this.ctx.getWebSockets(targetTag);
    const emitEof = parsed.output.emitEof;
    const eofFrame: SpindleLogFrame =
      parsed.output.reason === undefined
        ? { type: "control", state: "eof" }
        : { type: "control", state: "eof", message: parsed.output.reason };
    const serializedEof = emitEof ? encodeSpindleLogFrameToCbor(eofFrame) : null;
    let closed = 0;
    let failed = 0;

    for (const socket of sockets) {
      if (serializedEof !== null) {
        try {
          socket.send(serializedEof);
        } catch {
          failed += 1;
        }
      }
      safeCloseSocket(socket, 1000, parsed.output.reason ?? "closed");
      closed += 1;
    }
    return Response.json({ closed, failed });
  }

  async webSocketMessage(_ws: WebSocketLike, _message: string | ArrayBuffer): Promise<void> {
    // Auto-response handles "ping" -> "pong" during hibernation
  }

  async webSocketClose(
    ws: WebSocketLike,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    safeCloseSocket(ws, code, reason);
  }

  async webSocketError(ws: WebSocketLike, _error: unknown): Promise<void> {
    safeCloseSocket(ws, 1011, "websocket error");
  }
}

const maxBackfillBatchBytes = 256 * 1024;
const textEncoder = new TextEncoder();

function splitFramesByByteBudget(
  frames: readonly SpindleLogFrame[],
  maxBytes: number,
): SpindleLogFrame[][] {
  const batches: SpindleLogFrame[][] = [];
  let current: SpindleLogFrame[] = [];
  let currentBytes = 0;
  for (const frame of frames) {
    const frameBytes = textEncoder.encode(JSON.stringify(frame)).byteLength + 1;
    if (current.length > 0 && currentBytes + frameBytes > maxBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(frame);
    currentBytes += frameBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function splitBinaryFramesByByteBudget(
  frames: readonly Uint8Array[],
  maxBytes: number,
): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const frame of frames) {
    const encoded = encodeBase64(frame);
    const frameBytes = encoded.length + 3;
    if (current.length > 0 && currentBytes + frameBytes > maxBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(encoded);
    currentBytes += frameBytes;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function createDurableObjectLogStreamHub(
  namespace: DurableObjectNamespaceLike,
): LogStreamHub {
  return {
    async broadcast(channelKey: string, frame: SpindleLogFrame): Promise<void> {
      const stub = namespace.get(namespace.idFromName(channelKey));
      const response = await stub.fetch("https://log-stream.internal/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: channelKey, frame }),
      });
      if (!response.ok) {
        throw new Error(`LogStreamDO publish failed with HTTP ${response.status}`);
      }
    },
    async broadcastBatch(channelKey: string, frames: readonly SpindleLogFrame[]): Promise<void> {
      if (frames.length === 0) {
        return;
      }
      const stub = namespace.get(namespace.idFromName(channelKey));
      for (const batch of splitFramesByByteBudget(frames, maxBackfillBatchBytes)) {
        const response = await stub.fetch("https://log-stream.internal/publish", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel: channelKey, frames: batch }),
        });
        if (!response.ok) {
          throw new Error(`LogStreamDO publish failed with HTTP ${response.status}`);
        }
      }
    },
    async closeChannel(channelKey: string, reason?: string): Promise<void> {
      const stub = namespace.get(namespace.idFromName(channelKey));
      const response = await stub.fetch("https://log-stream.internal/close", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: channelKey, ...(reason !== undefined ? { reason } : {}) }),
      });
      if (!response.ok) {
        throw new Error(`LogStreamDO close failed with HTTP ${response.status}`);
      }
    },
  };
}

export function createDurableObjectLogStreamUpgrade(
  namespace: DurableObjectNamespaceLike,
): LogStreamUpgradeHandler {
  return async ({
    request,
    channelKey,
    backfillFrames,
    backfillBinaryFrames,
    lastBackfillCursor,
    readMissedChunks,
    isNowTerminal,
    responseProtocol,
    isTerminal,
  }) => {
    const subscriberId = crypto.randomUUID();
    const targetTag = `${subscriberTagPrefix}${subscriberId}`;
    const stub = namespace.get(namespace.idFromName(channelKey));
    const subscribeUrl = new URL("https://log-stream.internal/subscribe");
    subscribeUrl.searchParams.set("channel", channelKey);
    subscribeUrl.searchParams.set("subscriber", subscriberId);
    const safeProtocol = normalizeResponseProtocol(responseProtocol);
    if (safeProtocol !== undefined) {
      subscribeUrl.searchParams.set("protocol", safeProtocol);
    }

    const upgradeResponse = await stub.fetch(subscribeUrl.toString(), {
      method: "GET",
      headers: {
        upgrade: request.headers.get("upgrade") ?? "websocket",
      },
    });
    if (upgradeResponse.status !== 101) {
      return upgradeResponse;
    }

    // Target only this subscriber tag and bound each DO POST so large backfills never duplicate or spike memory
    if (backfillBinaryFrames !== undefined) {
      for (const batch of splitBinaryFramesByByteBudget(
        backfillBinaryFrames,
        maxBackfillBatchBytes,
      )) {
        const publishResponse = await stub.fetch("https://log-stream.internal/publish", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: channelKey,
            targetTag,
            binaryFramesBase64: batch,
          }),
        });
        if (!publishResponse.ok) {
          throw new Error(`LogStreamDO backfill failed with HTTP ${publishResponse.status}`);
        }
      }
    } else {
      for (const batch of splitFramesByByteBudget(backfillFrames, maxBackfillBatchBytes)) {
        const publishResponse = await stub.fetch("https://log-stream.internal/publish", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: channelKey,
            targetTag,
            frames: batch,
          }),
        });
        if (!publishResponse.ok) {
          throw new Error(`LogStreamDO backfill failed with HTTP ${publishResponse.status}`);
        }
      }
    }

    if (!isTerminal && readMissedChunks && lastBackfillCursor !== undefined) {
      const missedFrames = await readMissedChunks(lastBackfillCursor);
      for (const batch of splitBinaryFramesByByteBudget(missedFrames, maxBackfillBatchBytes)) {
        const publishResponse = await stub.fetch("https://log-stream.internal/publish", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channel: channelKey,
            targetTag,
            binaryFramesBase64: batch,
          }),
        });
        if (!publishResponse.ok) {
          throw new Error(`LogStreamDO tail backfill failed with HTTP ${publishResponse.status}`);
        }
      }
    }

    let shouldClose = isTerminal;
    if (!shouldClose && isNowTerminal) {
      shouldClose = await isNowTerminal();
    }
    if (shouldClose) {
      const lastFrame = backfillFrames[backfillFrames.length - 1];
      const alreadyHasEof =
        !isTerminal ||
        backfillBinaryFrames !== undefined ||
        (lastFrame?.type === "control" && lastFrame.state === "eof");
      await stub.fetch("https://log-stream.internal/close", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channel: channelKey,
          targetTag,
          reason: "pipeline finished",
          emitEof: !alreadyHasEof,
        }),
      });
    }

    return upgradeResponse;
  };
}
