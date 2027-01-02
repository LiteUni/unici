import { describe, expect, it } from "vitest";
import { decodeAtprotoEventFrame } from "../../../packages/server/src/crypto/cbor.ts";
import { InMemoryLogStreamHub } from "../../../packages/server/src/do/log-stream.ts";
import type { SpindleLogFrame } from "../../../packages/shared/src/index.ts";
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
    ]);
    expect(decodedBinary[0]?.body).toMatchObject({ content: "attempt-1 line", stream: "stdout" });
    expect(decodedBinary[1]?.body).toMatchObject({
      content: "switching to fallback attempt #2",
      stream: "stdout",
    });
    expect(decodedBinary[2]?.body).toMatchObject({ content: "attempt-2 line", stream: "stdout" });
  });

  it("splits multi-line data frames per line and normalizes outcome enum on CBOR encoding", async () => {
    const hub = new InMemoryLogStreamHub();
    const binaryReceived: Uint8Array[] = [];
    hub.subscribeBinary("pipeline:eval-multi", (bytes) => binaryReceived.push(bytes));

    await hub.broadcastBatch("pipeline:eval-multi", [
      { type: "data", cursor: 1, stream: "stderr", chunk: "\uFEFFerr-1\r\nerr-2\n" },
      { type: "control", state: "eof", workflow: "tests", step: 2, outcome: "failure" },
    ]);

    const decoded = binaryReceived.map(decodeCborFrame);
    expect(decoded).toHaveLength(3);
    expect(decoded[0]?.body).toMatchObject({ content: "err-1", stream: "stderr", step: 1 });
    expect(decoded[1]?.body).toMatchObject({ content: "err-2", stream: "stderr", step: 1 });
    expect(decoded[2]?.header).toEqual({ op: 1, t: "#control" });
    expect(decoded[2]?.body).toMatchObject({
      workflow: "tests",
      step: 2,
      status: "end",
      kind: "system",
      content: "Step completed",
      outcome: "failed",
    });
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
    expect(firstFrames[0]?.body).toMatchObject({
      status: "start",
      kind: "system",
      content: "Step started",
    });
    expect(firstFrames[1]?.body).toMatchObject({ content: "old-1", stream: "stdout" });
    expect(firstFrames[2]?.body).toMatchObject({
      status: "start",
      kind: "system",
      content: "Step started",
    });

    const secondFrames = secondServer.sent.map(decodeCborFrame);
    expect(secondFrames[1]?.body).toMatchObject({ content: "old-2", stream: "stdout" });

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
    expect(liveFrame.body).toMatchObject({ content: "attempt-2-live", stream: "stdout" });

    await entry.doInstance.webSocketClose(secondServer, 1006, "abnormal", false);
    expect(secondServer.closes[0]).toEqual({ code: 1000, reason: "abnormal" });

    secondServer.failOnClose = true;
    await expect(
      entry.doInstance.webSocketError(secondServer, new Error("boom")),
    ).resolves.toBeUndefined();

    secondServer.failOnClose = false;
    const frameCountBeforeClose = secondServer.sent.length;
    await hub.closeChannel(channel, "done");
    // Closing the channel terminates sockets with code 1000 instead of emitting a phantom step 0 frame
    expect(secondServer.sent.length).toBe(frameCountBeforeClose);
    expect(secondServer.closes).toContainEqual({ code: 1000, reason: "done" });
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
    expect(frames[1]?.body).toMatchObject({ content: "complete", stream: "stdout" });
    expect(frames[2]?.body).toMatchObject({ status: "end", content: "Step completed" });
    expect(frames[2]?.body).not.toHaveProperty("outcome");
    expect(server.closes).toEqual([{ code: 1000, reason: "pipeline finished" }]);
  });

  it("closes newly subscribed socket when isNowTerminal flips true without emitting a phantom step 0 frame", async () => {
    const harness = createFakeLogStreamDoHarness();
    const { upgrade } = harness;
    const channel = "pipeline:eval-race";

    const response = await upgrade({
      request: new Request("https://ci.example.com/logs", { headers: { upgrade: "websocket" } }),
      channelKey: channel,
      evaluationId: "eval-race",
      backfillFrames: [{ type: "data", cursor: 1, stream: "stdout", chunk: "tail\n" }],
      isNowTerminal: async () => true,
      isTerminal: false,
    });
    expect(response.status).toBe(101);
    const server = harness.getInstance(channel).pairs[0]!.server;
    const frames = server.sent.map(decodeCborFrame);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.header).toEqual({ op: 1, t: "#data" });
    expect(frames[0]?.body).toMatchObject({ content: "tail", stream: "stdout" });
    expect(server.closes).toEqual([{ code: 1000, reason: "pipeline finished" }]);
  });

  it("delivers terminal control outcome without duplicate onFrame EOF when notifyFrame is false", async () => {
    const hub = new InMemoryLogStreamHub();
    const seenFrames: SpindleLogFrame[] = [];
    const seenBinary: Uint8Array[] = [];
    const closedReasons: Array<string | undefined> = [];
    const channel = "pipeline:eval-terminal-outcome";

    hub.subscribe(
      channel,
      (frame) => seenFrames.push(frame),
      (reason) => closedReasons.push(reason),
    );
    hub.subscribeBinary(channel, (bytes) => seenBinary.push(bytes));

    const terminalFrame: SpindleLogFrame = {
      type: "control",
      state: "eof",
      workflow: "packages.x86_64-linux.cli",
      step: 1,
      kind: "user",
      message: "cli-1.0",
      outcome: "success",
    };
    await hub.broadcast(channel, terminalFrame);
    await hub.closeChannel(channel, terminalFrame.message, { notifyFrame: false });

    expect(seenFrames).toEqual([terminalFrame]);
    expect(closedReasons).toEqual(["cli-1.0"]);
    expect(seenBinary.map(decodeCborFrame)[0]?.body).toMatchObject({
      workflow: "packages.x86_64-linux.cli",
      step: 1,
      kind: "user",
      status: "end",
      content: "cli-1.0",
      outcome: "success",
    });
  });
});
