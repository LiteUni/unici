import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { SqlDatabase } from "../../db/database.ts";
import {
  type InMemoryLogStreamHub,
  encodeSpindleLogFramesToCbor,
  normalizeResponseProtocol,
  type LogStreamUpgradeHandler,
  type LogStreamUpgradeParams,
} from "../../do/log-stream.ts";

const wsAcceptMagic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const maxWsIncomingBytes = 64 * 1024;
export const maxWsBufferedBytes = 4 * 1024 * 1024;
const maxWsCloseReasonBytes = 123;
const terminalEvalStatuses = new Set(["succeeded", "failed", "cancelled"]);
const wsTextEncoder = new TextEncoder();

const nodeUpgradePlans = new WeakMap<Response, LogStreamUpgradeParams>();

export function encodeWsFrame(opcode: number, payload: Uint8Array): Buffer {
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

export function encodeWsCloseFrame(code: number, reason?: string): Buffer {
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

export function createNodeLogStreamUpgrade(): LogStreamUpgradeHandler {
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

export function getNodeUpgradePlan(response: Response): LogStreamUpgradeParams | undefined {
  return nodeUpgradePlans.get(response);
}

export function isValidWebSocketKey(raw: string | undefined): raw is string {
  if (!raw || raw.length !== 24 || !raw.endsWith("==")) {
    return false;
  }
  const decoded = Buffer.from(raw, "base64");
  return decoded.byteLength === 16 && decoded.toString("base64") === raw;
}

export async function writeHttpRejection(socket: Duplex, response: Response): Promise<void> {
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

export function attachNodeWebSocketSession(params: {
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
