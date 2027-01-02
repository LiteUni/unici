import { describe, expect, it, vi } from "vitest";
import {
  BatchLogReporter,
  maxLogChunkBytes,
  normalizeHttpUrl,
  splitIntoUtf8Chunks,
  utf8ByteLength,
} from "../../../packages/shared/src/client/reporter.ts";

describe("BatchLogReporter", () => {
  it("splits multi-byte UTF-8 text into bounded chunks without corrupting code points", () => {
    const text = "é".repeat(40);
    const chunks = splitIntoUtf8Chunks(text, 15);
    for (const chunk of chunks) {
      expect(utf8ByteLength(chunk)).toBeLessThanOrEqual(15);
      expect(chunk.includes("\uFFFD")).toBe(false);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("renders @nix internal-json lines and batches uploads up to 64 KB", async () => {
    const echoed: string[] = [];
    const requests: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(url),
        auth: headers.get("authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return new Response("{}", { status: 200 });
    });

    const reporter = new BatchLogReporter({
      target: {
        kind: "ingest",
        serverUrl: "https://ci.example.com",
        evaluationId: "eval-1",
        token: "oidc-jwt",
        attemptId: "att-1",
      },
      fetchImpl: fetchMock,
      onEcho: (text) => echoed.push(text),
      now: () => 1234,
    });

    reporter.pushLine('@nix {"action":"start","id":1,"type":105,"text":"building widget"}');
    reporter.pushLine('@nix {"action":"result","id":1,"type":101,"fields":["cc -O2 main.c"]}');
    reporter.pushLine('@nix {"action":"stop","id":1}');
    const bigLine = `x`.repeat(maxLogChunkBytes + 50);
    reporter.pushLine(bigLine);
    await reporter.close();

    expect(echoed[0]).toBe("building widget\n");
    expect(echoed[1]).toBe("cc -O2 main.c\n");
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]?.url).toBe("https://ci.example.com/api/v1/ingest/events");
    expect(requests[0]?.auth).toBe("Bearer oidc-jwt");
    const allEvents = requests.flatMap(
      (request) => (request.body as { events: Array<{ chunk: string }> }).events,
    );
    expect(allEvents.length).toBeGreaterThanOrEqual(3);
    for (const event of allEvents) {
      expect(utf8ByteLength(event.chunk)).toBeLessThanOrEqual(maxLogChunkBytes);
    }
  });

  it("retries transient 5xx and 429 responses but stops on 400", async () => {
    const statuses = [429, 503, 200];
    const fetchRetry = vi.fn<typeof fetch>(async () => {
      return new Response("{}", { status: statuses.shift() ?? 200 });
    });
    const sleep = vi.fn(async () => {});

    const reporter = new BatchLogReporter({
      target: { kind: "attempt", serverUrl: "https://ci.example.com", token: "claim-tok" },
      fetchImpl: fetchRetry,
      sleep,
      maxRetries: 3,
    });
    reporter.pushLine("hello");
    await reporter.close();
    expect(fetchRetry).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const fetchBadRequest = vi.fn<typeof fetch>(async () => new Response("bad", { status: 400 }));
    const failingReporter = new BatchLogReporter({
      target: { kind: "attempt", serverUrl: "https://ci.example.com", token: "claim-tok" },
      fetchImpl: fetchBadRequest,
      sleep,
      maxRetries: 3,
    });
    failingReporter.pushLine("boom");
    await expect(failingReporter.close()).rejects.toThrow("HTTP 400");
    expect(fetchBadRequest).toHaveBeenCalledTimes(1);
  });

  it("normalizes HTTP URLs and rejects embedded credentials or non-HTTP schemes", () => {
    expect(normalizeHttpUrl("https://ci.example.com/")).toBe("https://ci.example.com");
    expect(() => normalizeHttpUrl("https://user:pass@ci.example.com")).toThrow(
      "embedded credentials",
    );
    expect(() => normalizeHttpUrl("file:///etc/passwd")).toThrow("http or https");
  });
});
