import { describe, expect, it } from "vitest";
import { InMemoryLogStreamHub } from "../../../src/server/do/log-stream.ts";
import type { SpindleLogFrame } from "../../../src/shared/protocol.ts";
import { createFakeLogStreamDoHarness } from "./fake-log-stream-do.ts";

describe("InMemoryLogStreamHub", () => {
  it("stitches Attempt #1 and Attempt #2 frames continuously without dropping subscribers", async () => {
    const hub = new InMemoryLogStreamHub();
    const received: SpindleLogFrame[] = [];
    const closedReasons: Array<string | undefined> = [];

    hub.subscribe(
      "pipeline:eval-1",
      (frame) => received.push(frame),
      (reason) => closedReasons.push(reason),
    );
    hub.subscribe("pipeline:eval-1", () => {
      throw new Error("broken listener");
    });

    expect(hub.subscriberCount("pipeline:eval-1")).toBe(2);

    await hub.broadcast("pipeline:eval-1", {
      type: "data",
      cursor: 1,
      stream: "stdout",
      chunk: "attempt-1 line\n",
    });
    // Broken listener is removed while healthy subscriber remains attached
    expect(hub.subscriberCount("pipeline:eval-1")).toBe(1);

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

  it("delivers non-duplicating backfill to new subscribers, tolerates dead sockets, and handles reserved close codes", async () => {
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
      isTerminal: false,
    });
    expect(firstUpgrade.status).toBe(101);

    const secondUpgrade = await upgrade({
      request: new Request("https://ci.example.com/logs", { headers: { upgrade: "websocket" } }),
      channelKey: channel,
      evaluationId: "eval-99",
      backfillFrames: [
        { type: "control", state: "backfill" },
        { type: "data", cursor: 2, stream: "stdout", chunk: "old-2\n" },
        { type: "control", state: "live", cursor: 2 },
      ],
      isTerminal: false,
    });
    expect(secondUpgrade.status).toBe(101);

    const entry = harness.getInstance(channel);
    const firstServer = entry.pairs[0]!.server;
    const secondServer = entry.pairs[1]!.server;

    expect(firstServer.sent.map((line) => JSON.parse(line))).toEqual([
      { type: "control", state: "backfill" },
      { type: "data", cursor: 1, stream: "stdout", chunk: "old-1\n" },
      { type: "control", state: "live", cursor: 1 },
    ]);
    expect(secondServer.sent.map((line) => JSON.parse(line))).toEqual([
      { type: "control", state: "backfill" },
      { type: "data", cursor: 2, stream: "stdout", chunk: "old-2\n" },
      { type: "control", state: "live", cursor: 2 },
    ]);

    firstServer.failOnSend = true;
    await hub.broadcast(channel, {
      type: "data",
      cursor: 3,
      stream: "stdout",
      chunk: "attempt-2-live\n",
    });
    expect(firstServer.closes).toEqual([{ code: 1011, reason: "send failed" }]);
    expect(JSON.parse(secondServer.sent[secondServer.sent.length - 1]!)).toEqual({
      type: "data",
      cursor: 3,
      stream: "stdout",
      chunk: "attempt-2-live\n",
    });

    await entry.doInstance.webSocketClose(secondServer, 1006, "abnormal", false);
    expect(secondServer.closes[0]).toEqual({ code: 1000, reason: "abnormal" });

    secondServer.failOnClose = true;
    await expect(
      entry.doInstance.webSocketError(secondServer, new Error("boom")),
    ).resolves.toBeUndefined();

    await hub.closeChannel(channel, "done");
    expect(JSON.parse(secondServer.sent[secondServer.sent.length - 1]!)).toEqual({
      type: "control",
      state: "eof",
      message: "done",
    });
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
    expect(server.sent.map((raw) => JSON.parse(raw))).toEqual([
      { type: "control", state: "backfill" },
      { type: "data", cursor: 10, stream: "stdout", chunk: "complete\n" },
      { type: "control", state: "eof", cursor: 10 },
    ]);
    expect(server.closes).toEqual([{ code: 1000, reason: "pipeline finished" }]);
  });
});
