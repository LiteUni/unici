import * as v from "valibot";
import type { SpindleLogFrame } from "../../shared/protocol.ts";
import { spindleLogFrameSchema } from "../../shared/protocol.ts";

export interface LogStreamHub {
  broadcast(channelKey: string, frame: SpindleLogFrame): Promise<void>;
  broadcastBatch?(channelKey: string, frames: readonly SpindleLogFrame[]): Promise<void>;
  closeChannel(channelKey: string, reason?: string): Promise<void>;
}

export type LogStreamSubscriber = (frame: SpindleLogFrame) => void;
export type LogStreamCloseHandler = (reason?: string) => void;

export interface LogStreamUpgradeParams {
  request: Request;
  channelKey: string;
  evaluationId: string;
  backfillFrames: readonly SpindleLogFrame[];
  isTerminal: boolean;
}

export type LogStreamUpgradeHandler = (params: LogStreamUpgradeParams) => Promise<Response>;

interface MemorySubscriber {
  onFrame: LogStreamSubscriber;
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
    let subscribers = this.channels.get(channelKey);
    if (!subscribers) {
      subscribers = new Set<MemorySubscriber>();
      this.channels.set(channelKey, subscribers);
    }
    const entry: MemorySubscriber = { onFrame, onClose };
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
    for (const entry of subscribers) {
      for (const frame of frames) {
        try {
          entry.onFrame(frame);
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

  async closeChannel(channelKey: string, reason?: string): Promise<void> {
    const subscribers = this.channels.get(channelKey);
    if (!subscribers) {
      return;
    }
    this.channels.delete(channelKey);
    const eofFrame: SpindleLogFrame =
      reason === undefined
        ? { type: "control", state: "eof" }
        : { type: "control", state: "eof", message: reason };
    for (const entry of subscribers) {
      try {
        entry.onFrame(eofFrame);
      } catch {
        // Ignore broken listeners while draining channel close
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
  send(data: string): void;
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
  createUpgradeResponse?: (clientSocket: WebSocketLike) => Response;
}

const channelSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const subscriberTagPrefix = "sub:";

const publishPayloadSchema = v.object({
  channel: channelSchema,
  targetTag: v.optional(channelSchema),
  frame: v.optional(spindleLogFrameSchema),
  frames: v.optional(v.array(spindleLogFrameSchema)),
});

const closePayloadSchema = v.object({
  channel: channelSchema,
  targetTag: v.optional(channelSchema),
  reason: v.optional(v.pipe(v.string(), v.maxLength(120))),
  emitEof: v.optional(v.boolean(), true),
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

function defaultCreateUpgradeResponse(clientSocket: WebSocketLike): Response {
  return new Response(null, {
    status: 101,
    webSocket: clientSocket as WebSocket,
  } as ResponseInit);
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

// Implements Cloudflare WebSocket Hibernation without top-level cloudflare:workers import so Node tests can run directly
export class LogStreamDO {
  private readonly ctx: DurableObjectStateLike;
  private readonly createWebSocketPair: () => { 0: WebSocketLike; 1: WebSocketLike };
  private readonly createUpgradeResponse: (clientSocket: WebSocketLike) => Response;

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
    const pair = this.createWebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, tags);
    return this.createUpgradeResponse(client);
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
    const frames: SpindleLogFrame[] = [];
    if (parsed.output.frame !== undefined) {
      frames.push(parsed.output.frame);
    }
    if (parsed.output.frames !== undefined) {
      frames.push(...parsed.output.frames);
    }
    if (frames.length === 0) {
      return jsonError(400, "InvalidRequest", "Provide 'frame' or non-empty 'frames'");
    }
    const targetTag = parsed.output.targetTag ?? parsed.output.channel;
    const sockets = this.ctx.getWebSockets(targetTag);
    const serialized = frames.map((frame) => JSON.stringify(frame));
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
    const serializedEof = emitEof ? JSON.stringify(eofFrame) : null;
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
  return async ({ request, channelKey, backfillFrames, isTerminal }) => {
    const subscriberId = crypto.randomUUID();
    const targetTag = `${subscriberTagPrefix}${subscriberId}`;
    const stub = namespace.get(namespace.idFromName(channelKey));
    const subscribeUrl = new URL("https://log-stream.internal/subscribe");
    subscribeUrl.searchParams.set("channel", channelKey);
    subscribeUrl.searchParams.set("subscriber", subscriberId);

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

    if (isTerminal) {
      const lastFrame = backfillFrames[backfillFrames.length - 1];
      const alreadyHasEof = lastFrame?.type === "control" && lastFrame.state === "eof";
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
