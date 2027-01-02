import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeBase64,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../../packages/shared/src/encoding/encoding.ts";
import {
  buildDidWebDocument,
  clearJwksCache,
  generateEs256KeyPair,
  signEs256Jwt,
  signGitHubAppJwt,
  verifyEs256Jwt,
  verifyRs256Jwt,
  verifyRs256JwtWithJwk,
} from "../../../packages/server/src/crypto/jwt.ts";

function derToPem(label: string, bytes: ArrayBuffer): string {
  const b64 = encodeBase64(new Uint8Array(bytes));
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    chunks.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${chunks.join("\n")}\n-----END ${label}-----`;
}

async function signRs256TestJwt(params: {
  privateKey: CryptoKey;
  kid: string;
  iss: string;
  aud: string;
  exp: number;
}): Promise<string> {
  const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT", kid: params.kid });
  const payload = encodeJsonBase64Url({ iss: params.iss, aud: params.aud, exp: params.exp });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    params.privateKey,
    encodeUtf8(`${header}.${payload}`),
  );
  return `${header}.${payload}.${encodeBase64Url(new Uint8Array(sig))}`;
}

afterEach(() => {
  clearJwksCache();
});

describe("jwt", () => {
  it("signs GitHub App JWTs and verifies RS256 OIDC tokens with JWKS caching and rotation", async () => {
    const keyPair1 = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const keyPair2 = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );

    const pkcs8Pem = derToPem(
      "PRIVATE KEY",
      await crypto.subtle.exportKey("pkcs8", keyPair1.privateKey),
    );
    const pubJwk1 = { ...(await crypto.subtle.exportKey("jwk", keyPair1.publicKey)), kid: "k1" };
    const pubJwk2 = { ...(await crypto.subtle.exportKey("jwk", keyPair2.publicKey)), kid: "k2" };
    const nowSec = 1_700_000_000;

    const appJwt = await signGitHubAppJwt({
      appId: "12345",
      privateKeyPem: pkcs8Pem,
      nowSec,
    });
    const appClaims = await verifyRs256JwtWithJwk({
      token: appJwt,
      jwk: pubJwk1,
      expectedIssuer: "12345",
      nowSec,
    });
    expect(appClaims.iss).toBe("12345");

    // GitHub Apps issue PKCS#1 RSA private keys; verify the ASN.1 PKCS#1 -> PKCS#8 conversion path
    const pkcs1Pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1Pem = pkcs1Pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const pkcs1PubJwk = pkcs1Pair.publicKey.export({ format: "jwk" }) as JsonWebKey;
    const pkcs1AppJwt = await signGitHubAppJwt({
      appId: "67890",
      privateKeyPem: pkcs1Pem,
      nowSec,
    });
    const pkcs1Claims = await verifyRs256JwtWithJwk({
      token: pkcs1AppJwt,
      jwk: pkcs1PubJwk,
      expectedIssuer: "67890",
      nowSec,
    });
    expect(pkcs1Claims.iss).toBe("67890");

    const jwksResponses = [{ keys: [pubJwk1] }, { keys: [pubJwk1, pubJwk2] }];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      const body = jwksResponses.shift() ?? { keys: [pubJwk1, pubJwk2] };
      return new Response(JSON.stringify(body), { status: 200 });
    });

    const token1 = await signRs256TestJwt({
      privateKey: keyPair1.privateKey,
      kid: "k1",
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://ci.example.com",
      exp: nowSec + 300,
    });
    const verified1 = await verifyRs256Jwt({
      token: token1,
      jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
      expectedIssuer: "https://token.actions.githubusercontent.com",
      expectedAudience: "https://ci.example.com",
      fetchImpl: fetchMock,
      nowSec,
    });
    expect(verified1.aud).toBe("https://ci.example.com");

    // Second call with k1 hits cache
    await verifyRs256Jwt({
      token: token1,
      jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
      expectedIssuer: "https://token.actions.githubusercontent.com",
      expectedAudience: "https://ci.example.com",
      fetchImpl: fetchMock,
      nowSec,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unknown kid triggers a single rotation refetch when rotation interval elapsed
    const token2 = await signRs256TestJwt({
      privateKey: keyPair2.privateKey,
      kid: "k2",
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://ci.example.com",
      exp: nowSec + 300,
    });
    const verified2 = await verifyRs256Jwt({
      token: token2,
      jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
      expectedIssuer: "https://token.actions.githubusercontent.com",
      expectedAudience: "https://ci.example.com",
      fetchImpl: fetchMock,
      minRefreshIntervalMs: 0,
      nowSec,
    });
    expect(verified2.iss).toBe("https://token.actions.githubusercontent.com");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Random unknown kids within minRefreshIntervalMs do not amplify outbound JWKS fetches
    const bogus1 = await signRs256TestJwt({
      privateKey: keyPair2.privateKey,
      kid: "unknown-1",
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://ci.example.com",
      exp: nowSec + 300,
    });
    const bogus2 = await signRs256TestJwt({
      privateKey: keyPair2.privateKey,
      kid: "unknown-2",
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://ci.example.com",
      exp: nowSec + 300,
    });
    await expect(
      verifyRs256Jwt({
        token: bogus1,
        jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
        expectedIssuer: "https://token.actions.githubusercontent.com",
        expectedAudience: "https://ci.example.com",
        fetchImpl: fetchMock,
        minRefreshIntervalMs: 60_000,
        nowSec,
      }),
    ).rejects.toThrow("unknown-1");
    await expect(
      verifyRs256Jwt({
        token: bogus2,
        jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
        expectedIssuer: "https://token.actions.githubusercontent.com",
        expectedAudience: "https://ci.example.com",
        fetchImpl: fetchMock,
        minRefreshIntervalMs: 60_000,
        nowSec,
      }),
    ).rejects.toThrow("unknown-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("exports P-256 did:web identity and signs/verifies ES256 ATProto service auth JWTs", async () => {
    const keyPair = await generateEs256KeyPair();
    expect(keyPair.publicKeyMultibase.startsWith("z")).toBe(true);
    expect(keyPair.didKey).toBe(`did:key:${keyPair.publicKeyMultibase}`);

    const didDoc = buildDidWebDocument({
      hostname: "ci.example.com",
      publicKeyMultibase: keyPair.publicKeyMultibase,
      publicKeyJwk: keyPair.publicJwk,
    });
    expect(didDoc.id).toBe("did:web:ci.example.com");
    expect(didDoc.verificationMethod[0]?.publicKeyMultibase).toBe(keyPair.publicKeyMultibase);

    const nowSec = 1_700_000_000;
    const token = await signEs256Jwt({
      privateKey: keyPair.privateJwk,
      issuer: "did:web:ci.example.com",
      audience: "did:web:knot.example.com",
      lxm: "org.tangled.spindle.notifyEvent",
      nowSec,
      ttlSec: 60,
    });

    const claims = await verifyEs256Jwt({
      token,
      publicKey: keyPair.publicJwk,
      expectedIssuer: "did:web:ci.example.com",
      expectedAudience: "did:web:knot.example.com",
      expectedLxm: "org.tangled.spindle.notifyEvent",
      nowSec,
    });
    expect(claims.lxm).toBe("org.tangled.spindle.notifyEvent");

    await expect(
      verifyEs256Jwt({
        token,
        publicKey: keyPair.publicJwk,
        expectedLxm: "org.tangled.spindle.other",
        nowSec,
      }),
    ).rejects.toThrow("lxm mismatch");
  });
});
