import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { type CloudflareWorkerEnv } from "../../src/entry/cloudflare.ts";
import { generateEs256KeyPair } from "../../src/server/crypto/jwt.ts";

interface TestWorkerEnv extends CloudflareWorkerEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

describe("cloudflare worker entrypoint", () => {
  it("serves /healthz, /.well-known/did.json, Hydra /, /styles.css, and Spindle /xrpc/_health", async () => {
    const baseEnv = env as unknown as TestWorkerEnv;
    await applyD1Migrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
    const spindleKeys = await generateEs256KeyPair();
    const workerEnv: CloudflareWorkerEnv = {
      ...baseEnv,
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_SPINDLE_ENABLED: "true",
      UNICI_SPINDLE_HOSTNAME: "ci.example.com",
      UNICI_SPINDLE_DID: "did:web:ci.example.com",
      UNICI_SPINDLE_PRIVATE_KEY_JWK: JSON.stringify(spindleKeys.privateJwk),
      ASSETS: baseEnv.ASSETS,
    };

    const healthResp = await worker.fetch(
      new Request("https://ci.example.com/healthz"),
      workerEnv,
      dummyCtx,
    );
    expect(healthResp.status).toBe(200);
    expect(await healthResp.json()).toEqual({ service: "unici", status: "ok" });

    const didResp = await worker.fetch(
      new Request("https://ci.example.com/.well-known/did.json"),
      workerEnv,
      dummyCtx,
    );
    expect(didResp.status).toBe(200);
    expect(((await didResp.json()) as { id: string }).id).toBe("did:web:ci.example.com");

    const hydraResp = await worker.fetch(
      new Request("https://ci.example.com/", { headers: { accept: "text/html" } }),
      workerEnv,
      dummyCtx,
    );
    expect(hydraResp.status).toBe(200);
    expect(hydraResp.headers.get("content-type")).toContain("text/html");
    expect(hydraResp.headers.get("content-security-policy")).toContain("style-src 'self'");

    const spindleHealthResp = await worker.fetch(
      new Request("https://ci.example.com/xrpc/_health"),
      workerEnv,
      dummyCtx,
    );
    expect(spindleHealthResp.status).toBe(200);
    expect(await spindleHealthResp.json()).toMatchObject({
      status: "ok",
      service: "unici-spindle",
      did: "did:web:ci.example.com",
    });

    expect(baseEnv.ASSETS).toBeDefined();
    const cssResp = await worker.fetch(
      new Request("https://ci.example.com/styles.css"),
      workerEnv,
      dummyCtx,
    );
    expect(cssResp.status).toBe(200);
    expect(cssResp.headers.get("content-type")).toContain("text/css");

    await worker.scheduled(
      {} as ScheduledController,
      { ...workerEnv, UNICI_SPINDLE_ENABLED: "false" },
      dummyCtx,
    );
  });
});
