import { describe, expect, it, vi } from "vitest";
import { runServeCommand } from "../../../packages/cli/src/commands/serve.ts";
import { startNodeServer } from "../../../packages/server/src/runtimes/node.ts";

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

  it("starts the Node server entrypoint, serves /healthz, SPA shell, built assets, and overview API, and shuts down cleanly", async () => {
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

      const spaResponse = await fetch(`http://127.0.0.1:${handle.port}/`, {
        headers: { accept: "text/html" },
      });
      expect(spaResponse.status).toBe(200);
      expect(spaResponse.headers.get("content-type")).toContain("text/html");
      expect(spaResponse.headers.get("content-security-policy")).toContain("script-src 'self'");
      const spaHtml = await spaResponse.text();
      expect(spaHtml).toContain('<div id="root">');

      const scriptMatch = spaHtml.match(/src="(\/assets\/[^"]+\.js)"/);
      expect(scriptMatch).not.toBeNull();
      const assetResponse = await fetch(`http://127.0.0.1:${handle.port}${scriptMatch![1]}`);
      expect(assetResponse.status).toBe(200);
      expect(assetResponse.headers.get("content-type")).toContain("javascript");
      expect(assetResponse.headers.get("x-content-type-options")).toBe("nosniff");

      const overviewResponse = await fetch(`http://127.0.0.1:${handle.port}/api/v1/ui/overview`);
      expect(overviewResponse.status).toBe(200);
      expect(overviewResponse.headers.get("content-type")).toContain("application/json");
      expect(await overviewResponse.json()).toMatchObject({
        instance: { name: "unici" },
      });
    } finally {
      await handle.close();
    }
    await handle.closed;
  });
});
