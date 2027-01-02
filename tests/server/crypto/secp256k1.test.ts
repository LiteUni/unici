import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeSecp256k1Signature,
  decompressSecp256k1PublicKey,
  verifySecp256k1Sha256,
} from "../../../packages/server/src/crypto/secp256k1.ts";
import { verifyEs256kJwt } from "../../../packages/server/src/crypto/jwt.ts";
import {
  decodeBase64Url,
  encodeBase58Btc,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../../packages/shared/src/encoding/encoding.ts";

function exportSecp256k1Keys() {
  const pair = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const xBytes = decodeBase64Url(jwk.x);
  const yBytes = decodeBase64Url(jwk.y);
  const uncompressed = new Uint8Array(65);
  uncompressed[0] = 0x04;
  uncompressed.set(xBytes, 1);
  uncompressed.set(yBytes, 33);
  const compressed = new Uint8Array(33);
  compressed[0] = (yBytes[31]! & 1) === 1 ? 0x03 : 0x02;
  compressed.set(xBytes, 1);
  const prefixed = new Uint8Array(35);
  prefixed[0] = 0xe7;
  prefixed[1] = 0x01;
  prefixed.set(compressed, 2);
  const multibase = `z${encodeBase58Btc(prefixed)}`;
  return { pair, uncompressed, compressed, multibase };
}

describe("secp256k1 / ES256K", () => {
  it("decompresses compressed and uncompressed keys and rejects invalid curve points", () => {
    const { compressed, uncompressed } = exportSecp256k1Keys();
    const fromCompressed = decompressSecp256k1PublicKey(compressed);
    const fromUncompressed = decompressSecp256k1PublicKey(uncompressed);
    expect(fromCompressed).not.toBeNull();
    expect(fromCompressed).toEqual(fromUncompressed);

    // Point (1, 1) does not satisfy y^2 = x^3 + 7 mod p
    const offCurve = new Uint8Array(65);
    offCurve[0] = 0x04;
    offCurve[32] = 1;
    offCurve[64] = 1;
    expect(decompressSecp256k1PublicKey(offCurve)).toBeNull();

    // Point at infinity / zero bytes are invalid
    expect(decompressSecp256k1PublicKey(new Uint8Array(33))).toBeNull();
    expect(decompressSecp256k1PublicKey(new Uint8Array(65))).toBeNull();
    expect(decompressSecp256k1PublicKey(new Uint8Array(32))).toBeNull();
  });

  it("verifies both IEEE P1363 and ASN.1 DER SHA-256 signatures and rejects out-of-range r/s", async () => {
    const { pair, compressed, uncompressed } = exportSecp256k1Keys();
    const other = exportSecp256k1Keys();
    const message = encodeUtf8("atproto-service-auth-test-payload");

    const p1363Sig = new Uint8Array(
      nodeSign("sha256", message, { key: pair.privateKey, dsaEncoding: "ieee-p1363" }),
    );
    const derSig = new Uint8Array(
      nodeSign("sha256", message, { key: pair.privateKey, dsaEncoding: "der" }),
    );
    expect(p1363Sig.byteLength).toBe(64);
    expect(derSig[0]).toBe(0x30);

    expect(await verifySecp256k1Sha256(compressed, message, p1363Sig)).toBe(true);
    expect(await verifySecp256k1Sha256(uncompressed, message, derSig)).toBe(true);
    expect(await verifySecp256k1Sha256(other.compressed, message, p1363Sig)).toBe(false);
    expect(await verifySecp256k1Sha256(compressed, encodeUtf8("tampered"), p1363Sig)).toBe(false);

    // Reject zero r/s and trailing bytes in DER
    expect(decodeSecp256k1Signature(new Uint8Array(64))).toBeNull();
    const derWithTrailing = new Uint8Array(derSig.byteLength + 1);
    derWithTrailing.set(derSig, 0);
    expect(decodeSecp256k1Signature(derWithTrailing)).toBeNull();

    // Reject non-minimal 2-byte DER length (< 0x100)
    const nonMinimalDer = new Uint8Array(derSig.byteLength + 2);
    nonMinimalDer[0] = 0x30;
    nonMinimalDer[1] = 0x82;
    nonMinimalDer[2] = 0x00;
    nonMinimalDer[3] = derSig.byteLength - 2;
    nonMinimalDer.set(derSig.subarray(2), 4);
    expect(decodeSecp256k1Signature(nonMinimalDer)).toBeNull();

    // Reject r >= curveOrder
    const highR = new Uint8Array(64);
    highR.fill(0xff, 0, 32);
    highR[63] = 1;
    expect(decodeSecp256k1Signature(highR)).toBeNull();
  });

  it("verifies ES256K JWTs against compressed secp256k1 keys", async () => {
    const { pair, compressed, multibase } = exportSecp256k1Keys();
    expect(multibase.startsWith("zQ3s")).toBe(true);
    const nowSec = 1_700_000_000;
    const header = encodeJsonBase64Url({ alg: "ES256K", typ: "JWT" });
    const payload = encodeJsonBase64Url({
      iss: `did:key:${multibase}`,
      aud: "did:web:ci.example.com",
      lxm: "org.tangled.ci.queryPipelines",
      iat: nowSec,
      exp: nowSec + 60,
    });
    const sig = new Uint8Array(
      nodeSign("sha256", encodeUtf8(`${header}.${payload}`), {
        key: pair.privateKey,
        dsaEncoding: "ieee-p1363",
      }),
    );
    const token = `${header}.${payload}.${encodeBase64Url(sig)}`;
    const claims = await verifyEs256kJwt({
      token,
      publicKeyBytes: compressed,
      expectedIssuer: `did:key:${multibase}`,
      expectedAudience: "did:web:ci.example.com",
      expectedLxm: "org.tangled.ci.queryPipelines",
      nowSec,
    });
    expect(claims.iss).toBe(`did:key:${multibase}`);
  });
});
