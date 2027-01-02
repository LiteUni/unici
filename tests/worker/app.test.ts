import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { type CloudflareWorkerEnv } from "../../packages/server/src/runtimes/cloudflare.ts";
import { clearJwksCache, generateEs256KeyPair } from "../../packages/server/src/crypto/jwt.ts";
import {
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../packages/shared/src/encoding/encoding.ts";

interface TestWorkerEnv extends CloudflareWorkerEnv {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
  TEST_OIDC_ISSUER: string;
  TEST_OIDC_PRIVATE_JWK: string;
}

const dummyCtx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

async function signTestOidcToken(params: {
  privateJwk: JsonWebKey;
  issuer: string;
  audience: string;
  claims: Record<string, unknown>;
}): Promise<string> {
  const key = await crypto.subtle.importKey(
    "jwk",
    params.privateJwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT", kid: "worker-test-kid" });
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = encodeJsonBase64Url({
    iss: params.issuer,
    aud: params.audience,
    iat: nowSec - 10,
    exp: nowSec + 300,
    ...params.claims,
  });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encodeUtf8(`${header}.${payload}`),
  );
  return `${header}.${payload}.${encodeBase64Url(new Uint8Array(sig))}`;
}

describe("cloudflare worker entrypoint", () => {
  it("serves /healthz, /.well-known/did.json, Hydra /, built assets, and Spindle /xrpc/_health", async () => {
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
    expect(didResp.headers.get("access-control-allow-origin")).toBe("*");
    expect(((await didResp.json()) as { id: string }).id).toBe("did:web:ci.example.com");

    const corsPreflight = await worker.fetch(
      new Request("https://ci.example.com/xrpc/org.tangled.ci.queryPipelines", {
        method: "OPTIONS",
      }),
      workerEnv,
      dummyCtx,
    );
    expect(corsPreflight.status).toBe(204);
    expect(corsPreflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(corsPreflight.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");

    const hydraResp = await worker.fetch(
      new Request("https://ci.example.com/", { headers: { accept: "text/html" } }),
      workerEnv,
      dummyCtx,
    );
    expect(hydraResp.status).toBe(200);
    expect(hydraResp.headers.get("content-type")).toContain("text/html");
    expect(hydraResp.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(hydraResp.headers.get("content-security-policy")).toContain(
      "style-src 'self' 'unsafe-inline'",
    );
    expect(hydraResp.headers.get("vary")).toContain("Accept");
    const hydraHtml = await hydraResp.text();
    expect(hydraHtml).toContain('<div id="root"></div>');

    const overviewResp = await worker.fetch(
      new Request("https://ci.example.com/api/v1/ui/overview"),
      workerEnv,
      dummyCtx,
    );
    expect(overviewResp.status).toBe(200);
    expect(await overviewResp.json()).toMatchObject({
      instance: { spindleEnabled: true, spindleDid: "did:web:ci.example.com" },
    });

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
    const assetMatch = hydraHtml.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(assetMatch).not.toBeNull();
    const assetResp = await worker.fetch(
      new Request(`https://ci.example.com${assetMatch![1]}`),
      workerEnv,
      dummyCtx,
    );
    expect(assetResp.status).toBe(200);
    expect(assetResp.headers.get("content-type")).toContain("javascript");
    expect(assetResp.headers.get("x-content-type-options")).toBe("nosniff");

    const traversalResp = await worker.fetch(
      new Request("https://ci.example.com/assets/%2e%2e%2findex.html"),
      workerEnv,
      dummyCtx,
    );
    expect(traversalResp.status).toBe(400);
    expect(traversalResp.headers.get("x-content-type-options")).toBe("nosniff");

    await worker.scheduled(
      {} as ScheduledController,
      { ...workerEnv, UNICI_SPINDLE_ENABLED: "false" },
      dummyCtx,
    );
  });

  it("verifies GitHub OIDC JWKS over native workerd fetch, blocks JWKS redirects, and handles ingest lifecycle", async () => {
    clearJwksCache();
    const baseEnv = env as unknown as TestWorkerEnv;
    await applyD1Migrations(baseEnv.DB, baseEnv.TEST_MIGRATIONS);
    const privateJwk = JSON.parse(baseEnv.TEST_OIDC_PRIVATE_JWK) as JsonWebKey;
    const workerEnv: CloudflareWorkerEnv = {
      ...baseEnv,
      UNICI_PUBLIC_BASE_URL: "https://ci.example.com",
      UNICI_OIDC_ISSUER: baseEnv.TEST_OIDC_ISSUER,
      UNICI_ALLOWED_OWNERS: "acme",
      UNICI_SPINDLE_ENABLED: "false",
    };

    const token = await signTestOidcToken({
      privateJwk,
      issuer: baseEnv.TEST_OIDC_ISSUER,
      audience: "https://ci.example.com",
      claims: {
        repository: "acme/worker-test",
        repository_id: "42",
        run_id: "7001",
        run_attempt: "1",
        sha: "abc123",
        event_name: "push",
        ref: "refs/heads/main",
        ref_protected: "true",
      },
    });

    const planResp = await worker.fetch(
      new Request("https://ci.example.com/api/v1/ingest/plan", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSlug: "acme/worker-test",
          jobsetName: "main",
          commitSha: "abc123",
          builds: [
            {
              attrPath: "tests",
              system: "x86_64-linux",
              drvPath: "job:gha:7001:1:tests",
              nixName: "tests",
              outputs: [],
            },
          ],
        }),
      }),
      workerEnv,
      dummyCtx,
    );
    expect(planResp.status).toBe(201);
    const planBody = (await planResp.json()) as {
      evaluationId: string;
      builds: Array<{ id: string }>;
    };
    const buildId = planBody.builds[0]!.id;

    const eventsResp = await worker.fetch(
      new Request("https://ci.example.com/api/v1/ingest/events", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          evaluationId: planBody.evaluationId,
          events: [{ buildId, status: "succeeded", stream: "system" }],
        }),
      }),
      workerEnv,
      dummyCtx,
    );
    expect(eventsResp.status).toBe(200);

    const completeResp = await worker.fetch(
      new Request("https://ci.example.com/api/v1/ingest/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          evaluationId: planBody.evaluationId,
          buildId,
          status: "succeeded",
        }),
      }),
      workerEnv,
      dummyCtx,
    );
    expect(completeResp.status).toBe(200);

    clearJwksCache();
    const redirectIssuer = `${baseEnv.TEST_OIDC_ISSUER}/redirect`;
    const redirectToken = await signTestOidcToken({
      privateJwk,
      issuer: redirectIssuer,
      audience: "https://ci.example.com",
      claims: {
        repository: "acme/worker-test",
        repository_id: "42",
        run_id: "7002",
        run_attempt: "1",
        sha: "def456",
        event_name: "push",
        ref: "refs/heads/main",
        ref_protected: "true",
      },
    });
    const redirectResp = await worker.fetch(
      new Request("https://ci.example.com/api/v1/ingest/plan", {
        method: "POST",
        headers: {
          authorization: `Bearer ${redirectToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectSlug: "acme/worker-test",
          jobsetName: "main",
          commitSha: "def456",
          builds: [],
        }),
      }),
      { ...workerEnv, UNICI_OIDC_ISSUER: redirectIssuer },
      dummyCtx,
    );
    expect(redirectResp.status).toBe(401);
    expect(((await redirectResp.json()) as { error: string }).error).toContain("HTTP 302");
  });
});
