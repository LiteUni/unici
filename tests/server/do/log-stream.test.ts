import { describe, expect, it } from "vitest";
import { decodeAtprotoEventFrame } from "../../../src/server/crypto/cbor.ts";
import { InMemoryLogStreamHub } from "../../../src/server/do/log-stream.ts";
import type { SpindleLogFrame } from "../../../src/shared/protocol.ts";
import { createFakeLogStreamDoHarness } from "./fake-log-stream-do.ts";

function decodeCborFrame(entry: string | Uint8Array) {
  expect(entry).toBeInstanceOf(Uint8Array);
  return decodeAtprotoEventFrame(entry as Uint8Array);
}

describe("InMemoryLogStreamHub", () => {
  it("stitches Attempt #1 and Attempt #2 frames continuously without dropping subscribers", async () => {
    const hub = new InMemoryLogStreamHub();
    const received: SpindleLogFrame[] = [];
    const binaryReceived: Array<string | Uint8Array> = [];
    const closedReasons: Array<string | undefined> = [];

    hub.subscribe(
      "pipeline:eval-1",
      (frame) => received.push(frame),
      (reason) => closedReasons.push(reason),
    );
    hub.subscribeBinary("pipeline:eval-1", (bytes) => binaryReceived.push(bytes));
    hub.subscribe("pipeline:eval-1", () => {
      throw new Error("broken listener");
    });

    expect(hub.subscriberCount("pipeline:eval-1")).toBe(3);

    await hub.broadcast("pipeline:eval-1", {
      type: "data",
      cursor: 1,
      stream: "stdout",
      chunk: "attempt-1 line\n",
    });
    // Broken listener is removed while healthy subscribers remain attached
    expect(hub.subscriberCount("pipeline:eval-1")).toBe(2);

    await hub.broadcast("pipeline:eval-1", {
      type: "data",
      cursor: 2,
      stream: "system",
      chunk: "switching to fallback attempt #2\n",
    });
    await hub.broadcast("pipeline:eval-1", {
      type: "data",
      cursor: 3,
      stream: "stdout",
      chunk: "attempt-2 line\n",
    });
    await hub.closeChannel("pipeline:eval-1", "finished");

    expect(hub.subscriberCount("pipeline:eval-1")).toBe(0);
    expect(closedReasons).toEqual(["finished"]);
    expect(received).toEqual([
      { type: "data", cursor: 1, stream: "stdout", chunk: "attempt-1 line\n" },
      { type: "data", cursor: 2, stream: "system", chunk: "switching to fallback attempt #2\n" },
      { type: "data", cursor: 3, stream: "stdout", chunk: "attempt-2 line\n" },
      { type: "control", state: "eof", message: "finished" },
    ]);
    const decodedBinary = binaryReceived.map(decodeCborFrame);
    expect(decodedBinary.map((frame) => frame.header)).toEqual([
      { op: 1, t: "#data" },
      { op: 1, t: "#data" },
      { op: 1, t: "#data" },
      { op: 1, t: "#control" },
    ]);
    expect(decodedBinary[0]?.body.content).toBe("attempt-1 line\n");
    expect(decodedBinary[3]?.body).toMatchObject({ status: "end", content: "finished" });
  });
});

describe("LogStreamDO", () => {
  it("configures ping/pong hibernation auto-response and validates subscribe/publish/close", async () => {
    const harness = createFakeLogStreamDoHarness();
    const channel = "pipeline:eval-42";
    const entry = harness.getInstance(channel);

    expect(entry.state.autoResponse).toEqual({ request: "ping", response: "pong" });

    const missingUpgrade = await entry.doInstance.fetch(
      new Request(`https://log-stream.internal/subscribe?channel=${encodeURIComponent(channel)}`),
    );
    expect(missingUpgrade.status).toBe(426);

    const missingChannel = await entry.doInstance.fetch(
      new Request("https://log-stream.internal/subscribe", {
        headers: { upgrade: "websocket" },
      }),
    );
    expect(missingChannel.status).toBe(400);

    const invalidPublish = await entry.doInstance.fetch(
      new Request("https://log-stream.internal/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel }),
      }),
    );
    expect(invalidPublish.status).toBe(400);

    const badMethod = await entry.doInstance.fetch(
      new Request("https://log-stream.internal/publish", { method: "GET" }),
    );
    expect(badMethod.status).toBe(405);

    const unknownRoute = await entry.doInstance.fetch(
      new Request("https://log-stream.internal/unknown"),
    );
    expect(unknownRoute.status).toBe(404);
  });

  it("delivers binary DAG-CBOR backfill without duplication, echoes allowed subprotocol, tolerates dead sockets, and handles reserved close codes", async () => {
    const harness = createFakeLogStreamDoHarness();
    const { hub, upgrade } = harness;
    const channel = "pipeline:eval-99";

    const firstUpgrade = await upgrade({
      request: new Request("https://ci.example.com/logs", { headers: { upgrade: "websocket" } }),
      channelKey: channel,
      evaluationId: "eval-99",
      backfillFrames: [
        { type: "control", state: "backfill" },
        { type: "data", cursor: 1, stream: "stdout", chunk: "old-1\n" },
        { type: "control", state: "live", cursor: 1 },
      ],
      responseProtocol: "tangled.token",
      isTerminal: false,
    });
    expect(firstUpgrade.status).toBe(101);
    expect(firstUpgrade.headers.get("sec-websocket-protocol")).toBe("tangled.token");

    const secondUpgrade = await upgrade({
      request: new Request("https://ci.example.com/logs", { headers: { upgrade: "websocket" } }),
      channelKey: channel,
      evaluationId: "eval-99",
      backfillFrames: [
        { type: "control", state: "backfill" },
        { type: "data", cursor: 2, stream: "stdout", chunk: "old-2\n" },
        { type: "control", state: "live", cursor: 2 },
      ],
      responseProtocol: "untrusted.proto",
      isTerminal: false,
    });
    expect(secondUpgrade.status).toBe(101);
    expect(secondUpgrade.headers.get("sec-websocket-protocol")).toBeNull();

    const entry = harness.getInstance(channel);
    const firstServer = entry.pairs[0]!.server;
    const secondServer = entry.pairs[1]!.server;

    const firstFrames = firstServer.sent.map(decodeCborFrame);
    expect(firstFrames.map((frame) => frame.header)).toEqual([
      { op: 1, t: "#control" },
      { op: 1, t: "#data" },
      { op: 1, t: "#control" },
    ]);
    expect(firstFrames[0]?.body).toMatchObject({ status: "start", kind: "system" });
    expect(firstFrames[1]?.body.content).toBe("old-1\n");
    expect(firstFrames[2]?.body).toMatchObject({ status: "start", kind: "system" });

    const secondFrames = secondServer.sent.map(decodeCborFrame);
    expect(secondFrames[1]?.body.content).toBe("old-2\n");

    firstServer.failOnSend = true;
    await hub.broadcast(channel, {
      type: "data",
      cursor: 3,
      stream: "stdout",
      chunk: "attempt-2-live\n",
    });
    expect(firstServer.closes).toEqual([{ code: 1011, reason: "send failed" }]);
    const liveFrame = decodeCborFrame(secondServer.sent[secondServer.sent.length - 1]!);
    expect(liveFrame.header).toEqual({ op: 1, t: "#data" });
    expect(liveFrame.body.content).toBe("attempt-2-live\n");

    await entry.doInstance.webSocketClose(secondServer, 1006, "abnormal", false);
    expect(secondServer.closes[0]).toEqual({ code: 1000, reason: "abnormal" });

    secondServer.failOnClose = true;
    await expect(
      entry.doInstance.webSocketError(secondServer, new Error("boom")),
    ).resolves.toBeUndefined();

    await hub.closeChannel(channel, "done");
    const eofFrame = decodeCborFrame(secondServer.sent[secondServer.sent.length - 1]!);
    expect(eofFrame.header).toEqual({ op: 1, t: "#control" });
    expect(eofFrame.body).toMatchObject({
      status: "end",
      kind: "system",
      content: "done",
    });
    expect(eofFrame.body).not.toHaveProperty("outcome");
  });

  it("closes terminal subscriber immediately after backfill without emitting duplicate eof", async () => {
    const harness = createFakeLogStreamDoHarness();
    const { upgrade } = harness;
    const channel = "pipeline:eval-done";

    const response = await upgrade({
      request: new Request("https://ci.example.com/logs", { headers: { upgrade: "websocket" } }),
      channelKey: channel,
      evaluationId: "eval-done",
      backfillFrames: [
        { type: "control", state: "backfill" },
        { type: "data", cursor: 10, stream: "stdout", chunk: "complete\n" },
        { type: "control", state: "eof", cursor: 10 },
      ],
      isTerminal: true,
    });
    expect(response.status).toBe(101);
    const server = harness.getInstance(channel).pairs[0]!.server;
    const frames = server.sent.map(decodeCborFrame);
    expect(frames.map((frame) => frame.header)).toEqual([
      { op: 1, t: "#control" },
      { op: 1, t: "#data" },
      { op: 1, t: "#control" },
    ]);
    expect(frames[1]?.body.content).toBe("complete\n");
    expect(frames[2]?.body).toMatchObject({ status: "end" });
    expect(frames[2]?.body).not.toHaveProperty("outcome");
    expect(server.closes).toEqual([{ code: 1000, reason: "pipeline finished" }]);
  });
});
