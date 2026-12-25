import { describe, expect, it, vi } from "vitest";
import { runServeCommand } from "../../../src/cli/commands/serve.ts";
import { startNodeServer } from "../../../src/entry/node.ts";

describe("runServeCommand", () => {
  it("validates port and publicUrl and delegates to an injected server starter", async () => {
    await expect(runServeCommand({ host: "127.0.0.1", port: 0 })).rejects.toThrow("Invalid port");

    const starter = vi.fn(async () => {});
    await runServeCommand(
      {
        host: "127.0.0.1",
        port: 8787,
        publicUrl: "https://ci.example.com/",
      },
      starter,
    );
    expect(starter).toHaveBeenCalledWith({
      host: "127.0.0.1",
      port: 8787,
      publicUrl: "https://ci.example.com",
    });
  });

  it("starts the Node server entrypoint, serves /healthz and /styles.css, and shuts down cleanly", async () => {
    const handle = await startNodeServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      registerSignals: false,
    });
    try {
      const healthResponse = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(healthResponse.status).toBe(200);
      expect(await healthResponse.json()).toEqual({ service: "unici", status: "ok" });

      const cssResponse = await fetch(`http://127.0.0.1:${handle.port}/styles.css`);
      expect(cssResponse.status).toBe(200);
      expect(cssResponse.headers.get("content-type")).toContain("text/css");
    } finally {
      await handle.close();
    }
    await handle.closed;
  });
});
