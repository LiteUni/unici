import { describe, expect, it } from "vitest";
import { runKeygenCommand } from "../../../packages/cli/src/commands/keygen.ts";
import {
  importEs256PrivateKey,
  signEs256Jwt,
  verifyEs256Jwt,
} from "../../../packages/server/src/crypto/jwt.ts";

describe("runKeygenCommand", () => {
  it("generates an importable P-256 PEM private key, did identity, and claim secret", async () => {
    const bundle = await runKeygenCommand({ hostname: "ci.example.com" });

    expect(bundle.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
    expect(bundle.privateKeyPem.endsWith("\n-----END PRIVATE KEY-----")).toBe(true);
    expect(bundle.didKey.startsWith("did:key:z")).toBe(true);
    expect(bundle.didWeb).toBe("did:web:ci.example.com");
    expect(bundle.claimSecret.length).toBeGreaterThanOrEqual(40);

    const key = await importEs256PrivateKey(bundle.privateKeyPem);
    const nowSec = 1_700_000_000;
    const token = await signEs256Jwt({
      privateKey: key,
      issuer: bundle.didWeb ?? bundle.didKey,
      audience: "did:web:knot.example.com",
      nowSec,
    });
    const claims = await verifyEs256Jwt({
      token,
      publicKey: bundle.publicKeyJwk,
      expectedIssuer: "did:web:ci.example.com",
      expectedAudience: "did:web:knot.example.com",
      nowSec,
    });
    expect(claims.iss).toBe("did:web:ci.example.com");
  });
});
