import { describe, expect, it } from "vitest";
import { createCachesFromConfig } from "../../../packages/server/src/app.ts";
import { createAtticCache } from "../../../packages/server/src/caches/attic.ts";
import { createFirnCache } from "../../../packages/server/src/caches/firn.ts";
import { createNixHttpCache } from "../../../packages/server/src/caches/nix-http.ts";
import { loadServerConfig } from "../../../packages/server/src/config/config.ts";
import { decodeJsonBase64Url } from "../../../packages/shared/src/encoding/encoding.ts";

describe("firn cache adapter", () => {
  it("resolves PR overlay URL before main substituter and keeps PRs strictly read-only", async () => {
    const cache = createFirnCache({
      id: "firn-main",
      baseUrl: "https://cache.example.com/",
      mainRefs: ["main"],
      manualPushToken: "secret-main-token",
    });

    expect(
      cache.resolveReadUrls({
        trustTier: "ephemeral_sandboxed",
        isMainRef: false,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
      }),
    ).toEqual(["https://cache.example.com/pr/acme/widgets/42", "https://cache.example.com"]);

    expect(
      await cache.issueWriteCredentials({
        trustTier: "ephemeral_sandboxed",
        isMainRef: false,
        owner: "acme",
        repo: "widgets",
        prNumber: 42,
        gitRef: "refs/pull/42/merge",
      }),
    ).toBeNull();

    // Even if trustTier were trusted_only, a PR context must never receive firn MAIN_SCOPE push credentials
    expect(
      await cache.issueWriteCredentials({
        trustTier: "trusted_only",
        isMainRef: true,
        prNumber: 42,
        gitRef: "refs/heads/main",
      }),
    ).toBeNull();

    expect(
      await cache.issueWriteCredentials({
        trustTier: "trusted_only",
        isMainRef: true,
        gitRef: "refs/heads/release",
      }),
    ).toBeNull();

    expect(
      await cache.issueWriteCredentials({
        trustTier: "trusted_only",
        isMainRef: true,
        gitRef: "refs/heads/main",
      }),
    ).toEqual({
      cacheId: "firn-main",
      kind: "firn",
      endpoint: "https://cache.example.com",
      cacheName: "main",
      token: "secret-main-token",
      expiresAtSec: null,
      scope: "main",
    });
  });

  it("rejects unsafe PR path segments and insecure URLs", () => {
    const cache = createFirnCache({ id: "firn", baseUrl: "https://cache.example.com" });
    expect(() =>
      cache.resolveReadUrls({
        trustTier: "ephemeral_sandboxed",
        isMainRef: false,
        owner: "..",
        repo: "widgets",
        prNumber: 1,
      }),
    ).toThrow();
    expect(() => createFirnCache({ id: "bad", baseUrl: "http://cache.example.com" })).toThrow();
  });
});

describe("attic cache adapter", () => {
  it("mints HS256 JWTs scoped strictly per cache and separates main from prStaging", async () => {
    const cache = createAtticCache({
      id: "attic",
      baseUrl: "https://attic.example.com",
      mainCache: "prod",
      prStagingCache: "pr-staging",
      jwtAlg: "HS256",
      signingSecret: "attic-secret-key",
      allowPrStagingWrite: true,
    });

    expect(
      cache.resolveReadUrls({ trustTier: "ephemeral_sandboxed", isMainRef: false, prNumber: 7 }),
    ).toEqual(["https://attic.example.com/pr-staging", "https://attic.example.com/prod"]);

    const mainCreds = await cache.issueWriteCredentials({
      trustTier: "trusted_only",
      isMainRef: true,
    });
    expect(mainCreds?.scope).toBe("main");
    expect(mainCreds?.cacheName).toBe("prod");
    const mainClaims = decodeJsonBase64Url(mainCreds?.token.split(".")[1] ?? "") as Record<
      string,
      unknown
    >;
    expect(mainClaims["https://jwt.attic.rs/v1"]).toEqual({ caches: { prod: { r: 1, w: 1 } } });

    const prCreds = await cache.issueWriteCredentials({
      trustTier: "ephemeral_sandboxed",
      isMainRef: false,
      prNumber: 7,
    });
    expect(prCreds?.scope).toBe("pr_staging");
    expect(prCreds?.cacheName).toBe("pr-staging");
    const prClaims = decodeJsonBase64Url(prCreds?.token.split(".")[1] ?? "") as Record<
      string,
      unknown
    >;
    expect(prClaims["https://jwt.attic.rs/v1"]).toEqual({
      caches: { "pr-staging": { r: 1, w: 1 } },
    });
  });

  it("mints RS256 JWTs and rejects identical main/staging caches", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;

    const cache = createAtticCache({
      id: "attic-rs",
      baseUrl: "https://attic.example.com",
      mainCache: "prod",
      jwtAlg: "RS256",
      signingPrivateKeyPem: pem,
    });
    const creds = await cache.issueWriteCredentials({
      trustTier: "trusted_only",
      isMainRef: true,
    });
    expect(creds?.token.split(".").length).toBe(3);
    const header = decodeJsonBase64Url(creds?.token.split(".")[0] ?? "") as { alg: string };
    expect(header.alg).toBe("RS256");

    expect(() =>
      createAtticCache({
        id: "dup",
        baseUrl: "https://attic.example.com",
        mainCache: "same",
        prStagingCache: "same",
      }),
    ).toThrow();
  });
});

describe("nix-http cache adapter", () => {
  it("always acts as a read-only substituter", async () => {
    const cache = createNixHttpCache({
      id: "nixos",
      url: "https://cache.nixos.org/",
    });
    expect(cache.resolveReadUrls({ trustTier: "trusted_only", isMainRef: true })).toEqual([
      "https://cache.nixos.org",
    ]);
    expect(
      await cache.issueWriteCredentials({ trustTier: "trusted_only", isMainRef: true }),
    ).toBeNull();
  });
});

describe("createCachesFromConfig", () => {
  it("instantiates firn, attic, and nix_http caches from config and resolves secrets via envLookup", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const pemEscaped = `-----BEGIN PRIVATE KEY-----\\n${btoa(String.fromCharCode(...pkcs8))}\\n-----END PRIVATE KEY-----`;

    const config = loadServerConfig({
      UNICI_CACHES_JSON: JSON.stringify([
        {
          id: "firn-main",
          kind: "firn",
          url: "https://firn.example.com",
          priority: 20,
          manualPushTokenEnv: "FIRN_PUSH_TOKEN",
          mainRefs: ["main"],
        },
        {
          id: "attic-hs",
          kind: "attic",
          url: "https://attic.example.com",
          mainCache: "prod",
          prStagingCache: "staging",
          tokenSecretEnv: "ATTIC_SECRET",
          signingAlgorithm: "HS256",
          tokenTtlSec: 300,
        },
        {
          id: "attic-rs",
          kind: "attic",
          url: "https://attic-rs.example.com",
          mainCache: "prod",
          tokenSecretEnv: "ATTIC_PEM",
          signingAlgorithm: "RS256",
        },
        {
          id: "nixos",
          url: "https://cache.nixos.org",
        },
      ]),
    });

    const env = new Map([
      ["FIRN_PUSH_TOKEN", "firn-tok"],
      ["ATTIC_SECRET", "hs-secret"],
      ["ATTIC_PEM", pemEscaped],
    ]);
    const caches = createCachesFromConfig(config, (name) => env.get(name));
    expect(caches.map((cache) => [cache.id, cache.kind])).toEqual([
      ["firn-main", "firn"],
      ["attic-hs", "attic"],
      ["attic-rs", "attic"],
      ["nixos", "nix_http"],
    ]);

    expect(
      caches[0]?.resolveReadUrls({
        trustTier: "ephemeral_sandboxed",
        isMainRef: false,
        owner: "acme",
        repo: "pkg",
        prNumber: 3,
      }),
    ).toEqual(["https://firn.example.com/pr/acme/pkg/3", "https://firn.example.com"]);
    expect(
      await caches[0]?.issueWriteCredentials({
        trustTier: "trusted_only",
        isMainRef: true,
        gitRef: "refs/heads/main",
      }),
    ).toMatchObject({ kind: "firn", token: "firn-tok" });

    const atticHsCreds = await caches[1]?.issueWriteCredentials({
      trustTier: "trusted_only",
      isMainRef: true,
    });
    expect(atticHsCreds?.cacheName).toBe("prod");
    expect(atticHsCreds?.expiresAtSec).not.toBeNull();

    const atticRsCreds = await caches[2]?.issueWriteCredentials({
      trustTier: "trusted_only",
      isMainRef: true,
    });
    expect(atticRsCreds?.token.split(".").length).toBe(3);

    expect(caches[3]?.resolveReadUrls({ trustTier: "trusted_only", isMainRef: true })).toEqual([
      "https://cache.nixos.org",
    ]);
  });

  it("fails clearly when attic mainCache or configured secret env is missing", () => {
    const missingMain = loadServerConfig({
      UNICI_CACHES_JSON: JSON.stringify([
        { id: "bad-attic", kind: "attic", url: "https://attic.example.com" },
      ]),
    });
    expect(() => createCachesFromConfig(missingMain, () => undefined)).toThrow(
      "Attic cache bad-attic requires mainCache",
    );

    const missingSecret = loadServerConfig({
      UNICI_CACHES_JSON: JSON.stringify([
        {
          id: "bad-secret",
          kind: "attic",
          url: "https://attic.example.com",
          mainCache: "prod",
          tokenSecretEnv: "MISSING_KEY",
        },
      ]),
    });
    expect(() => createCachesFromConfig(missingSecret, () => undefined)).toThrow(
      "Missing signing key for attic cache bad-secret (env: MISSING_KEY)",
    );

    const missingFirnToken = loadServerConfig({
      UNICI_CACHES_JSON: JSON.stringify([
        {
          id: "bad-firn",
          kind: "firn",
          url: "https://firn.example.com",
          manualPushTokenEnv: "MISSING_FIRN",
        },
      ]),
    });
    expect(() => createCachesFromConfig(missingFirnToken, () => undefined)).toThrow(
      "Missing push token for firn cache bad-firn (env: MISSING_FIRN)",
    );
  });
});
