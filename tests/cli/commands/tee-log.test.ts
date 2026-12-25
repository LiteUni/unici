import { describe, expect, it, vi } from "vitest";
import { runTeeLogCommand } from "../../../src/cli/commands/tee-log.ts";

async function* chunksOf(items: readonly string[]): AsyncGenerator<string> {
  for (const item of items) {
    yield item;
  }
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
});
