import { describe, expect, it, vi } from "vitest";
import {
  NixActivityTracker,
  runTeeLogCommand,
  sliceEventBatches,
} from "../../../packages/cli/src/commands/tee-log.ts";
import { encodeJsonBase64Url } from "../../../packages/shared/src/encoding/encoding.ts";

async function* chunksOf(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) {
    yield item;
  }
}

function makeJwt(expSec: number): string {
  return `hdr.${encodeJsonBase64Url({ exp: expSec })}.sig`;
}

describe("runTeeLogCommand", () => {
  it("renders @nix internal-json lines and uploads chunks in ingest mode", async () => {
    const stdout: string[] = [];
    const uploaded: Array<{ evaluationId: string; events: Array<{ chunk: string }> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      uploaded.push(
        JSON.parse(String(init?.body)) as {
          evaluationId: string;
          events: Array<{ chunk: string }>;
        },
      );
      return Response.json({ ok: true });
    });

    await runTeeLogCommand(
      {
        serverUrl: "https://ci.example.com",
        evaluationId: "eval-42",
        token: "oidc-tok",
      },
      {
        input: chunksOf([
          '@nix {"action":"start","id":1,"type":105,"text":"building app"}\n',
          '@nix {"action":"result","id":1,"type":101,"fields":["step 1"]}\n',
        ]),
        writeStdout: (text) => stdout.push(text),
        writeStderr: () => {},
        fetchImpl: fetchMock,
      },
    );

    expect(stdout).toEqual(["building app\n", "step 1\n"]);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.evaluationId).toBe("eval-42");
    expect(uploaded[0]?.events[0]?.chunk).toContain("step 1");
  });

  it("supports local render-only mode when serverUrl is omitted", async () => {
    const stdout: string[] = [];
    const result = await runTeeLogCommand(
      {},
      {
        input: chunksOf(['@nix {"action":"msg","level":0,"msg":"plain message"}\n']),
        writeStdout: (text) => stdout.push(text),
        writeStderr: () => {},
      },
    );

    expect(stdout).toEqual(["plain message\n"]);
    expect(result.tailText).toBe("plain message\n");
  });

  it("mints and refreshes OIDC tokens and streams per-drv status events", async () => {
    let mintCount = 0;
    let firstUpload = true;
    const uploadedEvents: Array<Record<string, unknown>> = [];
    const authHeaders: string[] = [];
    const stdout: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://oidc.example.com/token")) {
        mintCount += 1;
        return Response.json({ value: makeJwt(2000 + mintCount * 600) });
      }
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get("authorization") ?? "");
      if (firstUpload) {
        firstUpload = false;
        return new Response("expired", { status: 401 });
      }
      const body = JSON.parse(String(init?.body)) as { events: Array<Record<string, unknown>> };
      uploadedEvents.push(...body.events);
      return Response.json({ ok: true });
    });

    await runTeeLogCommand(
      {
        serverUrl: "https://ci.example.com",
        oidc: true,
        env: {
          UNICI_EVAL_ID: "eval-oidc-1",
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.com/token",
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
        },
      },
      {
        input: chunksOf([
          '@nix {"action":"start","id":1,"type":105,"fields":["/nix/store/aaa-ok.drv"],"text":"building ok"}\n',
          '@nix {"action":"result","id":1,"type":101,"fields":["compiling ok"]}\n',
          '@nix {"action":"stop","id":1}\n',
          '@nix {"action":"start","id":2,"type":105,"fields":["/nix/store/bbb-fail.drv"],"text":"building fail"}\n',
          '@nix {"action":"stop","id":2}\n',
          '@nix {"action":"msg","level":0,"msg":"error: builder for \'/nix/store/bbb-fail.drv\' failed with exit code 1"}\n',
        ]),
        writeStdout: (text) => stdout.push(text),
        writeStderr: () => {},
        fetchImpl: fetchMock,
        now: () => 1_000_000,
      },
    );

    expect(mintCount).toBe(2);
    expect(authHeaders).toHaveLength(2);
    expect(authHeaders[0]).not.toBe(authHeaders[1]);
    expect(
      uploadedEvents.some((e) => e.drvPath === "/nix/store/aaa-ok.drv" && e.status === "running"),
    ).toBe(true);
    expect(
      uploadedEvents.some((e) => e.drvPath === "/nix/store/aaa-ok.drv" && e.status === "succeeded"),
    ).toBe(true);
    expect(
      uploadedEvents.some(
        (e) => e.drvPath === "/nix/store/bbb-fail.drv" && e.status === "failed_build",
      ),
    ).toBe(true);
    expect(
      uploadedEvents.some(
        (e) => e.drvPath === "/nix/store/bbb-fail.drv" && e.status === "succeeded",
      ),
    ).toBe(false);
    expect(stdout).toContain("compiling ok\n");
  });

  it("defers stop->succeeded until finish() even across unrelated parallel msgs", () => {
    const tracker = new NixActivityTracker();
    expect(
      tracker.onLine(
        '@nix {"action":"start","id":9,"type":105,"fields":["/nix/store/zzz-one.drv"]}',
        10,
      ).events,
    ).toEqual([
      { drvPath: "/nix/store/zzz-one.drv", status: "running", stream: "system", timestamp: 10 },
    ]);
    expect(tracker.onLine('@nix {"action":"stop","id":9}', 20).events).toEqual([]);
    // Unrelated interleaved msg must not prematurely commit pending stop as succeeded
    expect(
      tracker.onLine('@nix {"action":"msg","level":3,"msg":"copying path /nix/store/foo"}', 25)
        .events,
    ).toEqual([]);
    expect(
      tracker.onLine(
        '@nix {"action":"msg","level":0,"msg":"error: builder for \'/nix/store/zzz-one.drv\' failed"}',
        26,
      ).events,
    ).toEqual([
      {
        drvPath: "/nix/store/zzz-one.drv",
        status: "failed_build",
        stream: "system",
        timestamp: 26,
        failureMessage: "error: builder for '/nix/store/zzz-one.drv' failed",
      },
    ]);
    expect(tracker.finish(30)).toEqual([]);
  });

  it("splits event batches by serialized byte limit as well as count", () => {
    const events = Array.from({ length: 40 }, () => ({
      stream: "stdout",
      chunk: "x".repeat(60_000),
    }));
    const batches = sliceEventBatches(events, 100, 1_500_000);
    expect(batches.length).toBeGreaterThanOrEqual(2);
    for (const batch of batches) {
      expect(Buffer.byteLength(JSON.stringify({ events: batch }), "utf8")).toBeLessThanOrEqual(
        1_500_000,
      );
    }
  });
});
