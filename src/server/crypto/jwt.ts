import * as v from "valibot";
import {
  decodeBase64,
  decodeBase64Url,
  decodeJsonBase64Url,
  encodeBase58Btc,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../shared/encoding.ts";
import { readBoundedBytes } from "../http/body.ts";
import { verifySecp256k1Sha256 } from "./secp256k1.ts";

const defaultJwksCacheTtlMs = 300_000;
const defaultMinJwksRefreshIntervalMs = 60_000;
const defaultUnknownKidCacheTtlMs = 60_000;
const defaultJwksFetchTimeoutMs = 5_000;
const maxJwksBytes = 256 * 1024;
const maxUnknownKidEntriesPerUrl = 512;
const defaultClockSkewSec = 60;
const textDecoder = new TextDecoder();
const p256MulticodecPrefix = new Uint8Array([0x80, 0x24]);
const pkcs8RsaHeaderPrefix = new Uint8Array([
  0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

const jwtHeaderSchema = v.object({
  alg: v.string(),
  typ: v.optional(v.string()),
  kid: v.optional(v.string()),
});

const jwtClaimsSchema = v.looseObject({
  iss: v.optional(v.string()),
  sub: v.optional(v.string()),
  aud: v.optional(v.union([v.string(), v.array(v.string())])),
  exp: v.optional(v.number()),
  nbf: v.optional(v.number()),
  iat: v.optional(v.number()),
  jti: v.optional(v.string()),
  lxm: v.optional(v.string()),
});

export type JwtClaims = v.InferOutput<typeof jwtClaimsSchema>;

const jwkSchema = v.looseObject({
  kty: v.string(),
  kid: v.optional(v.string()),
  alg: v.optional(v.string()),
  use: v.optional(v.string()),
  n: v.optional(v.string()),
  e: v.optional(v.string()),
  crv: v.optional(v.string()),
  x: v.optional(v.string()),
  y: v.optional(v.string()),
  d: v.optional(v.string()),
});

const jwksResponseSchema = v.object({
  keys: v.array(jwkSchema),
});

interface CachedJwks {
  keys: JsonWebKey[];
  fetchedAtMs: number;
  expiresAtMs: number;
  unknownKids: Map<string, number>;
}

const jwksCache = new Map<string, CachedJwks>();
const inflightJwksFetches = new Map<string, Promise<CachedJwks>>();

export function clearJwksCache(): void {
  jwksCache.clear();
  inflightJwksFetches.clear();
}

function encodeAsn1Length(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function wrapAsn1(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const lengthBytes = encodeAsn1Length(content.byteLength);
  const out = new Uint8Array(1 + lengthBytes.byteLength + content.byteLength);
  out[0] = tag;
  out.set(lengthBytes, 1);
  out.set(content, 1 + lengthBytes.byteLength);
  return out;
}

export function pkcs1ToPkcs8(pkcs1Bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const wrappedKey = wrapAsn1(0x04, pkcs1Bytes);
  const body = new Uint8Array(pkcs8RsaHeaderPrefix.byteLength + wrappedKey.byteLength);
  body.set(pkcs8RsaHeaderPrefix, 0);
  body.set(wrappedKey, pkcs8RsaHeaderPrefix.byteLength);
  return wrapAsn1(0x30, body);
}

function parsePem(pem: string): { label: string; der: Uint8Array<ArrayBuffer> } {
  const lines = pem
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const header = lines[0];
  const footer = lines[lines.length - 1];
  if (!header || !footer || !header.startsWith("-----BEGIN ") || !header.endsWith("-----")) {
    throw new Error("Invalid PEM header");
  }
  const label = header.slice("-----BEGIN ".length, -"-----".length);
  if (footer !== `-----END ${label}-----`) {
    throw new Error("Mismatched PEM footer");
  }
  const body = lines.slice(1, -1).join("");
  return { label, der: decodeBase64(body) };
}

async function importRsaPrivateKeyPem(pem: string): Promise<CryptoKey> {
  const { label, der } = parsePem(pem);
  // GitHub Apps issue PKCS#1 RSA keys while WebCrypto only imports PKCS#8
  let pkcs8Der: Uint8Array<ArrayBuffer>;
  if (label === "PRIVATE KEY") {
    pkcs8Der = der;
  } else if (label === "RSA PRIVATE KEY") {
    pkcs8Der = pkcs1ToPkcs8(der);
  } else {
    throw new Error(`Unsupported RSA private key PEM label: ${label}`);
  }
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8Der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

function parseJwtParts(token: string): {
  header: v.InferOutput<typeof jwtHeaderSchema>;
  claims: JwtClaims;
  signingInput: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
} {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed JWT: expected 3 segments");
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    throw new Error("Malformed JWT: empty segment");
  }
  const header = v.parse(jwtHeaderSchema, decodeJsonBase64Url(headerPart));
  const claims = v.parse(jwtClaimsSchema, decodeJsonBase64Url(payloadPart));
  return {
    header,
    claims,
    signingInput: encodeUtf8(`${headerPart}.${payloadPart}`),
    signature: decodeBase64Url(signaturePart),
  };
}

function assertClaims(params: {
  claims: JwtClaims;
  expectedIssuer?: string;
  expectedAudience?: string;
  expectedLxm?: string;
  nowSec: number;
  clockSkewSec: number;
}): void {
  const { claims, expectedIssuer, expectedAudience, expectedLxm, nowSec, clockSkewSec } = params;
  if (expectedIssuer !== undefined && claims.iss !== expectedIssuer) {
    throw new Error(`JWT issuer mismatch: expected ${expectedIssuer}`);
  }
  if (expectedAudience !== undefined) {
    const aud = claims.aud;
    const matched = Array.isArray(aud) ? aud.includes(expectedAudience) : aud === expectedAudience;
    if (!matched) {
      throw new Error(`JWT audience mismatch: expected ${expectedAudience}`);
    }
  }
  if (expectedLxm !== undefined && claims.lxm !== expectedLxm) {
    throw new Error(`JWT lxm mismatch: expected ${expectedLxm}`);
  }
  if (claims.exp === undefined) {
    throw new Error("JWT missing exp claim");
  }
  if (claims.exp + clockSkewSec <= nowSec) {
    throw new Error("JWT expired");
  }
  if (claims.nbf !== undefined && claims.nbf - clockSkewSec > nowSec) {
    throw new Error("JWT not yet valid");
  }
}

export async function signGitHubAppJwt(params: {
  appId: string;
  privateKeyPem: string;
  nowSec?: number;
  ttlSec?: number;
}): Promise<string> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = params.ttlSec ?? 540;
  const headerPart = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });
  const payloadPart = encodeJsonBase64Url({
    iat: nowSec - 60,
    exp: nowSec + ttlSec,
    iss: params.appId,
  });
  const key = await importRsaPrivateKeyPem(params.privateKeyPem);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    encodeUtf8(`${headerPart}.${payloadPart}`),
  );
  return `${headerPart}.${payloadPart}.${encodeBase64Url(new Uint8Array(signature))}`;
}

function recordUnknownKid(entry: CachedJwks, kid: string, nowMs: number, ttlMs: number): void {
  if (entry.unknownKids.size >= maxUnknownKidEntriesPerUrl) {
    const oldestKey = entry.unknownKids.keys().next().value;
    if (oldestKey !== undefined) {
      entry.unknownKids.delete(oldestKey);
    }
  }
  entry.unknownKids.set(kid, nowMs + ttlMs);
}

async function fetchJwksEntry(
  jwksUrl: string,
  fetchImpl: typeof fetch,
  cacheTtlMs: number,
  forceRefresh: boolean,
): Promise<CachedJwks> {
  const nowMs = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (!forceRefresh && cached && cached.expiresAtMs > nowMs) {
    return cached;
  }
  const existing = inflightJwksFetches.get(jwksUrl);
  if (existing) {
    return existing;
  }
  const fetchPromise = (async (): Promise<CachedJwks> => {
    const response = await fetchImpl(jwksUrl, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(defaultJwksFetchTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch JWKS from ${jwksUrl}: HTTP ${response.status}`);
    }
    const bytesResult = await readBoundedBytes(response, maxJwksBytes, "JWKS");
    if (!bytesResult.ok) {
      throw new Error(`Failed to fetch JWKS from ${jwksUrl}: ${bytesResult.error}`);
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(textDecoder.decode(bytesResult.value));
    } catch {
      throw new Error(`Failed to parse JWKS from ${jwksUrl}`);
    }
    const parsed = v.parse(jwksResponseSchema, rawJson);
    const keys = parsed.keys as JsonWebKey[];
    const fetchedAtMs = Date.now();
    const presentKids = new Set(
      keys
        .map((entry) => (entry as JsonWebKey & { kid?: string }).kid)
        .filter((kid): kid is string => typeof kid === "string"),
    );
    const unknownKids = new Map<string, number>();
    if (cached) {
      for (const [kid, expiresAtMs] of cached.unknownKids) {
        if (expiresAtMs > fetchedAtMs && !presentKids.has(kid)) {
          unknownKids.set(kid, expiresAtMs);
        }
      }
    }
    const entry: CachedJwks = {
      keys,
      fetchedAtMs,
      expiresAtMs: fetchedAtMs + cacheTtlMs,
      unknownKids,
    };
    jwksCache.set(jwksUrl, entry);
    return entry;
  })().finally(() => {
    inflightJwksFetches.delete(jwksUrl);
  });
  inflightJwksFetches.set(jwksUrl, fetchPromise);
  return fetchPromise;
}

export async function verifyRs256JwtWithJwk(params: {
  token: string;
  jwk: JsonWebKey;
  expectedIssuer?: string;
  expectedAudience?: string;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<JwtClaims> {
  const parsed = parseJwtParts(params.token);
  if (parsed.header.alg !== "RS256") {
    throw new Error(`Unexpected JWT alg: ${parsed.header.alg}`);
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    params.jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    parsed.signature,
    parsed.signingInput,
  );
  if (!valid) {
    throw new Error("Invalid RS256 JWT signature");
  }
  assertClaims({
    claims: parsed.claims,
    expectedIssuer: params.expectedIssuer,
    expectedAudience: params.expectedAudience,
    nowSec: params.nowSec ?? Math.floor(Date.now() / 1000),
    clockSkewSec: params.clockSkewSec ?? defaultClockSkewSec,
  });
  return parsed.claims;
}

export async function verifyRs256Jwt(params: {
  token: string;
  jwksUrl: string;
  expectedIssuer: string;
  expectedAudience?: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  minRefreshIntervalMs?: number;
  unknownKidCacheTtlMs?: number;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<JwtClaims> {
  const parsed = parseJwtParts(params.token);
  if (parsed.header.alg !== "RS256") {
    throw new Error(`Unexpected JWT alg: ${parsed.header.alg}`);
  }
  const fetchImpl = params.fetchImpl ?? fetch;
  const cacheTtlMs = params.cacheTtlMs ?? defaultJwksCacheTtlMs;
  const minRefreshIntervalMs = params.minRefreshIntervalMs ?? defaultMinJwksRefreshIntervalMs;
  const unknownKidCacheTtlMs = params.unknownKidCacheTtlMs ?? defaultUnknownKidCacheTtlMs;
  let entry = await fetchJwksEntry(params.jwksUrl, fetchImpl, cacheTtlMs, false);
  const selectCandidates = (candidates: JsonWebKey[]): JsonWebKey[] => {
    const rsaKeys = candidates.filter((candidate) => {
      if (candidate.kty !== "RSA") {
        return false;
      }
      const typed = candidate as JsonWebKey & { use?: string; alg?: string };
      if (typed.use !== undefined && typed.use !== "sig") {
        return false;
      }
      if (typed.alg !== undefined && typed.alg !== "RS256") {
        return false;
      }
      return true;
    });
    if (parsed.header.kid !== undefined) {
      const matched = rsaKeys.find(
        (candidate) => (candidate as JsonWebKey & { kid?: string }).kid === parsed.header.kid,
      );
      return matched ? [matched] : [];
    }
    return rsaKeys;
  };
  let matchingKeys = selectCandidates(entry.keys);
  if (matchingKeys.length === 0 && parsed.header.kid !== undefined) {
    const kid = parsed.header.kid;
    const nowMs = Date.now();
    const negativeExpiresAt = entry.unknownKids.get(kid);
    if (negativeExpiresAt !== undefined && negativeExpiresAt > nowMs) {
      throw new Error(`No matching RS256 JWK found for kid=${kid}`);
    }
    if (nowMs - entry.fetchedAtMs < minRefreshIntervalMs) {
      recordUnknownKid(entry, kid, nowMs, unknownKidCacheTtlMs);
      throw new Error(`No matching RS256 JWK found for kid=${kid}`);
    }
    // Rate-limit rotation refetches so arbitrary unknown kids cannot amplify outbound JWKS requests
    entry = await fetchJwksEntry(params.jwksUrl, fetchImpl, cacheTtlMs, true);
    matchingKeys = selectCandidates(entry.keys);
    if (matchingKeys.length === 0) {
      recordUnknownKid(entry, kid, Date.now(), unknownKidCacheTtlMs);
    }
  }
  if (matchingKeys.length === 0) {
    throw new Error(`No matching RS256 JWK found for kid=${parsed.header.kid ?? "<none>"}`);
  }
  let lastError: unknown;
  for (const jwk of matchingKeys) {
    try {
      return await verifyRs256JwtWithJwk({
        token: params.token,
        jwk,
        expectedIssuer: params.expectedIssuer,
        expectedAudience: params.expectedAudience,
        nowSec: params.nowSec,
        clockSkewSec: params.clockSkewSec,
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Invalid RS256 JWT signature");
}

export async function generateEs256KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
  publicKeyMultibase: string;
  didKey: string;
}> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const identity = await exportP256PublicKeyIdentity(pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    privateJwk,
    publicJwk: identity.jwk,
    publicKeyMultibase: identity.publicKeyMultibase,
    didKey: identity.didKey,
  };
}

export async function importEs256PrivateKey(input: string | JsonWebKey): Promise<CryptoKey> {
  if (typeof input !== "string") {
    return crypto.subtle.importKey("jwk", input, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ]);
  }
  const trimmed = input.trim();
  if (trimmed.startsWith("{")) {
    const jwk = JSON.parse(trimmed) as JsonWebKey;
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ]);
  }
  const { label, der } = parsePem(trimmed);
  if (label !== "PRIVATE KEY") {
    throw new Error(`Unsupported ES256 private key PEM label: ${label}`);
  }
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
  ]);
}

export async function importEs256PublicKey(input: string | JsonWebKey): Promise<CryptoKey> {
  if (typeof input !== "string") {
    return crypto.subtle.importKey("jwk", input, { name: "ECDSA", namedCurve: "P-256" }, true, [
      "verify",
    ]);
  }
  const trimmed = input.trim();
  if (trimmed.startsWith("{")) {
    const jwk = JSON.parse(trimmed) as JsonWebKey;
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, true, [
      "verify",
    ]);
  }
  const { label, der } = parsePem(trimmed);
  if (label !== "PUBLIC KEY") {
    throw new Error(`Unsupported ES256 public key PEM label: ${label}`);
  }
  return crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, true, [
    "verify",
  ]);
}

export async function exportP256PublicKeyIdentity(input: CryptoKey | JsonWebKey): Promise<{
  jwk: JsonWebKey;
  publicKeyMultibase: string;
  didKey: string;
}> {
  const key =
    input instanceof CryptoKey
      ? input
      : await crypto.subtle.importKey("jwk", input, { name: "ECDSA", namedCurve: "P-256" }, true, [
          "verify",
        ]);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error("Expected uncompressed 65-byte P-256 public key");
  }
  const x = raw.subarray(1, 33);
  const yLast = raw[64] ?? 0;
  const compressed = new Uint8Array(33);
  compressed[0] = (yLast & 1) === 1 ? 0x03 : 0x02;
  compressed.set(x, 1);
  const prefixed = new Uint8Array(p256MulticodecPrefix.byteLength + compressed.byteLength);
  prefixed.set(p256MulticodecPrefix, 0);
  prefixed.set(compressed, p256MulticodecPrefix.byteLength);
  const publicKeyMultibase = `z${encodeBase58Btc(prefixed)}`;
  return {
    jwk,
    publicKeyMultibase,
    didKey: `did:key:${publicKeyMultibase}`,
  };
}

export interface DidWebDocument {
  "@context": string[];
  id: string;
  verificationMethod: Array<{
    id: string;
    type: string;
    controller: string;
    publicKeyMultibase: string;
    publicKeyJwk?: JsonWebKey;
  }>;
  service: Array<{
    id: string;
    type: string;
    serviceEndpoint: string;
  }>;
}

export function buildDidWebDocument(params: {
  hostname: string;
  publicKeyMultibase: string;
  publicKeyJwk?: JsonWebKey;
  serviceEndpoint?: string;
}): DidWebDocument {
  const did = `did:web:${params.hostname}`;
  const serviceEndpoint = params.serviceEndpoint ?? `https://${params.hostname}`;
  const verificationMethod: DidWebDocument["verificationMethod"][number] = {
    id: `${did}#atproto`,
    type: "Multikey",
    controller: did,
    publicKeyMultibase: params.publicKeyMultibase,
  };
  if (params.publicKeyJwk !== undefined) {
    verificationMethod.publicKeyJwk = params.publicKeyJwk;
  }
  return {
    "@context": ["https://www.w3.org/ns/did/v1", "https://w3id.org/security/multikey/v1"],
    id: did,
    verificationMethod: [verificationMethod],
    service: [
      {
        id: "#tangled_spindle",
        type: "TangledSpindle",
        serviceEndpoint,
      },
    ],
  };
}

export async function signEs256Jwt(params: {
  privateKey: CryptoKey | string | JsonWebKey;
  issuer: string;
  audience: string;
  lxm?: string;
  jti?: string;
  nowSec?: number;
  ttlSec?: number;
}): Promise<string> {
  const key =
    params.privateKey instanceof CryptoKey
      ? params.privateKey
      : await importEs256PrivateKey(params.privateKey);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = params.ttlSec ?? 60;
  const headerPart = encodeJsonBase64Url({ alg: "ES256", typ: "JWT" });
  const claims: Record<string, unknown> = {
    iss: params.issuer,
    aud: params.audience,
    iat: nowSec,
    exp: nowSec + ttlSec,
    jti: params.jti ?? crypto.randomUUID(),
  };
  if (params.lxm !== undefined) {
    claims.lxm = params.lxm;
  }
  const payloadPart = encodeJsonBase64Url(claims);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encodeUtf8(`${headerPart}.${payloadPart}`),
  );
  return `${headerPart}.${payloadPart}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function verifyEs256Jwt(params: {
  token: string;
  publicKey: CryptoKey | string | JsonWebKey;
  expectedIssuer?: string;
  expectedAudience?: string;
  expectedLxm?: string;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<JwtClaims> {
  const parsed = parseJwtParts(params.token);
  if (parsed.header.alg !== "ES256") {
    throw new Error(`Unexpected JWT alg: ${parsed.header.alg}`);
  }
  const key =
    params.publicKey instanceof CryptoKey
      ? params.publicKey
      : await importEs256PublicKey(params.publicKey);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    parsed.signature,
    parsed.signingInput,
  );
  if (!valid) {
    throw new Error("Invalid ES256 JWT signature");
  }
  assertClaims({
    claims: parsed.claims,
    expectedIssuer: params.expectedIssuer,
    expectedAudience: params.expectedAudience,
    expectedLxm: params.expectedLxm,
    nowSec: params.nowSec ?? Math.floor(Date.now() / 1000),
    clockSkewSec: params.clockSkewSec ?? defaultClockSkewSec,
  });
  return parsed.claims;
}

export async function verifyEs256kJwt(params: {
  token: string;
  publicKeyBytes: Uint8Array;
  expectedIssuer?: string;
  expectedAudience?: string;
  expectedLxm?: string;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<JwtClaims> {
  const parsed = parseJwtParts(params.token);
  if (parsed.header.alg !== "ES256K") {
    throw new Error(`Unexpected JWT alg: ${parsed.header.alg}`);
  }
  const valid = await verifySecp256k1Sha256(
    params.publicKeyBytes,
    parsed.signingInput,
    parsed.signature,
  );
  if (!valid) {
    throw new Error("Invalid ES256K JWT signature");
  }
  assertClaims({
    claims: parsed.claims,
    expectedIssuer: params.expectedIssuer,
    expectedAudience: params.expectedAudience,
    expectedLxm: params.expectedLxm,
    nowSec: params.nowSec ?? Math.floor(Date.now() / 1000),
    clockSkewSec: params.clockSkewSec ?? defaultClockSkewSec,
  });
  return parsed.claims;
}
