import * as v from "valibot";
import { decodeBase64Url, decodeJsonBase64Url, encodeBase64Url } from "../../../shared/encoding.ts";
import type { SpindleAdmission } from "../../config/config.ts";
import type { JwtClaims } from "../../crypto/jwt.ts";
import { verifyEs256Jwt, verifyEs256kJwt } from "../../crypto/jwt.ts";
import { decompressSecp256k1PublicKey } from "../../crypto/secp256k1.ts";
import { readBoundedBytes } from "../../http/body.ts";
import { isDisallowedExternalHost, isLoopbackHostname } from "../../http/url.ts";

const defaultDidCacheTtlMs = 300_000;
const defaultDidFetchTimeoutMs = 5_000;
const maxDidDocumentBytes = 256 * 1024;
const maxDidCacheEntries = 512;
const maxReplayCacheEntries = 4096;
const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const p256FieldPrime = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const p256CurveB = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const p256SqrtExponent = (p256FieldPrime + 1n) >> 2n;

const verificationMethodSchema = v.looseObject({
  id: v.string(),
  type: v.string(),
  controller: v.optional(v.string()),
  publicKeyMultibase: v.optional(v.string()),
  publicKeyJwk: v.optional(v.record(v.string(), v.unknown())),
});

const serviceEntrySchema = v.looseObject({
  id: v.string(),
  type: v.string(),
  serviceEndpoint: v.optional(v.string()),
});

const didDocumentSchema = v.looseObject({
  id: v.string(),
  verificationMethod: v.optional(v.array(verificationMethodSchema), []),
  service: v.optional(v.array(serviceEntrySchema), []),
});

export type DidDocument = v.InferOutput<typeof didDocumentSchema>;
export type DidDocumentService = v.InferOutput<typeof serviceEntrySchema>;

const unverifiedHeaderSchema = v.looseObject({
  alg: v.picklist(["ES256", "ES256K"]),
});

const unverifiedIssSchema = v.looseObject({
  iss: v.pipe(v.string(), v.minLength(1)),
});

export type DidVerificationKey =
  | { alg: "ES256"; key: CryptoKey }
  | { alg: "ES256K"; publicKeyBytes: Uint8Array };

interface CachedDidKeys {
  keys: DidVerificationKey[];
  expiresAtMs: number;
}

const didKeyCache = new Map<string, CachedDidKeys>();
const seenServiceAuthJtis = new Map<string, number>();

export function clearDidCache(): void {
  didKeyCache.clear();
  seenServiceAuthJtis.clear();
}

function recordServiceAuthJti(key: string, expiresAtSec: number, nowSec: number): boolean {
  const existingExp = seenServiceAuthJtis.get(key);
  if (existingExp !== undefined && existingExp > nowSec) {
    return false;
  }
  if (seenServiceAuthJtis.size >= maxReplayCacheEntries) {
    for (const [entryKey, entryExp] of seenServiceAuthJtis) {
      if (entryExp <= nowSec) {
        seenServiceAuthJtis.delete(entryKey);
      }
    }
    if (seenServiceAuthJtis.size >= maxReplayCacheEntries) {
      const oldestKey = seenServiceAuthJtis.keys().next().value;
      if (oldestKey !== undefined) {
        seenServiceAuthJtis.delete(oldestKey);
      }
    }
  }
  seenServiceAuthJtis.set(key, expiresAtSec);
  return true;
}

function decodeBase58Btc(input: string): Uint8Array<ArrayBuffer> {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === "1") {
    leadingZeros += 1;
  }
  let value = 0n;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    const digit = base58Alphabet.indexOf(ch);
    if (digit < 0) {
      throw new Error(`Invalid base58btc character: ${ch}`);
    }
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let current = ((base % modulus) + modulus) % modulus;
  let exp = exponent;
  while (exp > 0n) {
    if ((exp & 1n) === 1n) {
      result = (result * current) % modulus;
    }
    current = (current * current) % modulus;
    exp >>= 1n;
  }
  return result;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

function bigIntToBytes32(value: bigint): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(32);
  let remaining = value;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return out;
}

async function importMultibaseKey(publicKeyMultibase: string): Promise<DidVerificationKey | null> {
  if (!publicKeyMultibase.startsWith("z")) {
    return null;
  }
  const decoded = decodeBase58Btc(publicKeyMultibase.slice(1));
  if (decoded.byteLength < 3) {
    return null;
  }
  if (decoded[0] === 0xe7 && decoded[1] === 0x01) {
    const publicKeyBytes = decoded.slice(2);
    if (!decompressSecp256k1PublicKey(publicKeyBytes)) {
      return null;
    }
    return { alg: "ES256K", publicKeyBytes };
  }
  if (decoded.byteLength !== 35 || decoded[0] !== 0x80 || decoded[1] !== 0x24) {
    return null;
  }
  const prefix = decoded[2];
  if (prefix !== 0x02 && prefix !== 0x03) {
    return null;
  }
  const xBytes = decoded.subarray(3, 35);
  const x = bytesToBigInt(xBytes);
  if (x >= p256FieldPrime) {
    return null;
  }
  // P-256 uses a = -3 and p ≡ 3 (mod 4), allowing direct modular square root recovery
  const rhs =
    ((((x * x - 3n) * x + p256CurveB) % p256FieldPrime) + p256FieldPrime) % p256FieldPrime;
  let y = modPow(rhs, p256SqrtExponent, p256FieldPrime);
  if ((y * y) % p256FieldPrime !== rhs) {
    return null;
  }
  const wantOdd = prefix === 0x03;
  if (((y & 1n) === 1n) !== wantOdd) {
    y = p256FieldPrime - y;
  }
  const yBytes = bigIntToBytes32(y);
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(xBytes),
    y: encodeBase64Url(yBytes),
  };
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  return { alg: "ES256", key };
}

function isLowercaseAlphanumeric(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 122;
    if (!isDigit && !isLower) {
      return false;
    }
  }
  return true;
}

function isDisallowedDidHost(hostname: string): boolean {
  return isDisallowedExternalHost(hostname);
}

export function resolveDidDocumentUrl(
  did: string,
  plcDirectoryUrl: string,
  allowInsecureLocalhost = false,
): string {
  if (did.startsWith("did:plc:")) {
    const id = did.slice("did:plc:".length);
    if (!isLowercaseAlphanumeric(id)) {
      throw new Error(`Invalid did:plc identifier: ${did}`);
    }
    const base = plcDirectoryUrl.endsWith("/") ? plcDirectoryUrl.slice(0, -1) : plcDirectoryUrl;
    const parsedBase = new URL(base);
    if (parsedBase.username || parsedBase.password) {
      throw new Error("PLC directory URL must not contain credentials");
    }
    if (
      parsedBase.protocol !== "https:" &&
      !(
        allowInsecureLocalhost &&
        parsedBase.protocol === "http:" &&
        isLoopbackHostname(parsedBase.hostname)
      )
    ) {
      throw new Error("PLC directory URL must use https");
    }
    if (!allowInsecureLocalhost && isDisallowedDidHost(parsedBase.hostname)) {
      throw new Error("PLC directory host is not allowed");
    }
    return `${base}/${did}`;
  }
  if (did.startsWith("did:web:")) {
    const suffix = did.slice("did:web:".length);
    const segments = suffix.split(":");
    const rawHost = segments[0];
    if (!rawHost) {
      throw new Error(`Invalid did:web identifier: ${did}`);
    }
    const decodedHost = decodeURIComponent(rawHost);
    if (
      decodedHost.includes("@") ||
      decodedHost.includes("/") ||
      decodedHost.includes("?") ||
      decodedHost.includes("#") ||
      decodedHost.includes("\\")
    ) {
      throw new Error(`Invalid did:web host: ${did}`);
    }
    const pathSegments = segments.slice(1).map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (decoded.length === 0 || decoded === "." || decoded === ".." || decoded.includes("/")) {
        throw new Error(`Invalid did:web path segment: ${did}`);
      }
      return encodeURIComponent(decoded);
    });
    const probeUrl = new URL(`https://${decodedHost}`);
    if (!allowInsecureLocalhost && isDisallowedDidHost(probeUrl.hostname)) {
      throw new Error(`did:web host is not allowed: ${did}`);
    }
    const scheme =
      allowInsecureLocalhost && isLoopbackHostname(probeUrl.hostname) ? "http:" : "https:";
    const url = new URL(`${scheme}//${decodedHost}`);
    if (url.username || url.password) {
      throw new Error(`did:web host must not contain credentials: ${did}`);
    }
    url.pathname =
      pathSegments.length === 0 ? "/.well-known/did.json" : `/${pathSegments.join("/")}/did.json`;
    return url.toString();
  }
  throw new Error(`Unsupported DID method: ${did}`);
}

const textDecoder = new TextDecoder();

export async function fetchDidDocument(params: {
  did: string;
  plcDirectoryUrl: string;
  fetchImpl?: typeof fetch;
  fetchTimeoutMs?: number;
  allowedDidWebHosts?: readonly string[];
  allowInsecureLocalhost?: boolean;
}): Promise<DidDocument> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const fetchTimeoutMs = params.fetchTimeoutMs ?? defaultDidFetchTimeoutMs;
  const allowInsecureLocalhost = params.allowInsecureLocalhost ?? false;
  const allowedHosts = params.allowedDidWebHosts
    ? new Set(params.allowedDidWebHosts.map((host) => host.toLowerCase()))
    : null;
  const docUrl = resolveDidDocumentUrl(params.did, params.plcDirectoryUrl, allowInsecureLocalhost);
  if (params.did.startsWith("did:web:") && allowedHosts !== null) {
    const host = new URL(docUrl).hostname.toLowerCase();
    if (!allowedHosts.has(host)) {
      throw new Error(`did:web host ${host} is not allowlisted`);
    }
  }
  const response = await fetchImpl(docUrl, {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(fetchTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Failed to resolve DID ${params.did}: HTTP ${response.status}`);
  }
  const bodyResult = await readBoundedBytes(response, maxDidDocumentBytes, "DID document");
  if (!bodyResult.ok) {
    throw new Error(`Failed to resolve DID ${params.did}: ${bodyResult.error}`);
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(textDecoder.decode(bodyResult.value));
  } catch {
    throw new Error(`Failed to parse DID document for ${params.did}`);
  }
  const parsed = v.parse(didDocumentSchema, rawJson);
  if (parsed.id !== params.did) {
    throw new Error(`DID document id mismatch: expected ${params.did}, got ${parsed.id}`);
  }
  return parsed;
}

export type DidKeyResolver = (did: string) => Promise<readonly DidVerificationKey[]>;

export function createDidResolver(options: {
  plcDirectoryUrl: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  fetchTimeoutMs?: number;
  allowedDidWebHosts?: readonly string[];
  allowInsecureLocalhost?: boolean;
}): (did: string) => Promise<DidVerificationKey[]> {
  const cacheTtlMs = options.cacheTtlMs ?? defaultDidCacheTtlMs;

  return async (did: string): Promise<DidVerificationKey[]> => {
    if (did.startsWith("did:key:")) {
      const key = await importMultibaseKey(did.slice("did:key:".length));
      if (!key) {
        throw new Error(`Unsupported did:key algorithm: ${did}`);
      }
      return [key];
    }

    const nowMs = Date.now();
    const cached = didKeyCache.get(did);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.keys;
    }

    const parsed = await fetchDidDocument({
      did,
      plcDirectoryUrl: options.plcDirectoryUrl,
      fetchImpl: options.fetchImpl,
      fetchTimeoutMs: options.fetchTimeoutMs,
      allowedDidWebHosts: options.allowedDidWebHosts,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
    });

    // Accept only the ATProto signing verification method owned by this DID
    const keys: DidVerificationKey[] = [];
    for (const method of parsed.verificationMethod) {
      if (
        (method.id !== `${did}#atproto` && method.id !== "#atproto") ||
        method.controller !== did
      ) {
        continue;
      }
      if (method.publicKeyJwk && method.publicKeyJwk.kty === "EC") {
        if (method.publicKeyJwk.crv === "P-256") {
          const imported = await crypto.subtle.importKey(
            "jwk",
            method.publicKeyJwk as JsonWebKey,
            { name: "ECDSA", namedCurve: "P-256" },
            true,
            ["verify"],
          );
          keys.push({ alg: "ES256", key: imported });
          continue;
        }
        if (
          method.publicKeyJwk.crv === "secp256k1" &&
          typeof method.publicKeyJwk.x === "string" &&
          typeof method.publicKeyJwk.y === "string"
        ) {
          const xBytes = decodeBase64Url(method.publicKeyJwk.x);
          const yBytes = decodeBase64Url(method.publicKeyJwk.y);
          if (xBytes.byteLength === 32 && yBytes.byteLength === 32) {
            const uncompressed = new Uint8Array(65);
            uncompressed[0] = 0x04;
            uncompressed.set(xBytes, 1);
            uncompressed.set(yBytes, 33);
            if (decompressSecp256k1PublicKey(uncompressed)) {
              keys.push({ alg: "ES256K", publicKeyBytes: uncompressed });
              continue;
            }
          }
        }
      }
      if (method.publicKeyMultibase) {
        const imported = await importMultibaseKey(method.publicKeyMultibase);
        if (imported) {
          keys.push(imported);
        }
      }
    }
    if (keys.length === 0) {
      throw new Error(`No ES256/ES256K #atproto verification key found for ${did}`);
    }
    if (didKeyCache.size >= maxDidCacheEntries) {
      for (const [cachedDid, cachedEntry] of didKeyCache) {
        if (cachedEntry.expiresAtMs <= nowMs) {
          didKeyCache.delete(cachedDid);
        }
      }
      if (didKeyCache.size >= maxDidCacheEntries) {
        const oldestKey = didKeyCache.keys().next().value;
        if (oldestKey !== undefined) {
          didKeyCache.delete(oldestKey);
        }
      }
    }
    didKeyCache.set(did, { keys, expiresAtMs: nowMs + cacheTtlMs });
    return keys;
  };
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const spaceIndex = authorizationHeader.indexOf(" ");
  if (spaceIndex <= 0) {
    return null;
  }
  const scheme = authorizationHeader.slice(0, spaceIndex);
  if (scheme.toLowerCase() !== "bearer") {
    return null;
  }
  const token = authorizationHeader.slice(spaceIndex + 1).trim();
  return token.length > 0 ? token : null;
}

export function extractWebSocketSubprotocolAuth(
  subprotocolHeader: string | undefined,
): { token: string; responseProtocol: "tangled.token" } | null {
  if (!subprotocolHeader) {
    return null;
  }
  const parts = subprotocolHeader
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (parts.length !== 2 || parts[0] !== "tangled.token") {
    return null;
  }
  const token = parts[1];
  if (!token) {
    return null;
  }
  return { token, responseProtocol: "tangled.token" };
}

function peekJwtHeaderAndIssuer(token: string): { alg: "ES256" | "ES256K"; iss: string } {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    throw new Error("Malformed JWT: expected 3 segments");
  }
  const header = v.parse(unverifiedHeaderSchema, decodeJsonBase64Url(parts[0]));
  const claims = v.parse(unverifiedIssSchema, decodeJsonBase64Url(parts[1]));
  return { alg: header.alg, iss: claims.iss };
}

export type ServiceAuthResult =
  | { ok: true; did: string; claims: JwtClaims }
  | { ok: false; status: 401; error: string; message: string };

export async function verifySpindleServiceAuth(params: {
  authorizationHeader?: string | undefined;
  token?: string | undefined;
  expectedAudience: string;
  expectedLxm: string;
  resolveDidKeys: DidKeyResolver;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<ServiceAuthResult> {
  const token = params.token ?? extractBearerToken(params.authorizationHeader);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: "AuthRequired",
      message: "Missing Bearer service auth JWT",
    };
  }
  let alg: "ES256" | "ES256K";
  let issuer: string;
  try {
    const peeked = peekJwtHeaderAndIssuer(token);
    alg = peeked.alg;
    issuer = peeked.iss;
  } catch (error) {
    return {
      ok: false,
      status: 401,
      error: "InvalidToken",
      message: error instanceof Error ? error.message : "Malformed service auth JWT",
    };
  }
  let rawKeys: readonly DidVerificationKey[];
  try {
    rawKeys = await params.resolveDidKeys(issuer);
  } catch (error) {
    return {
      ok: false,
      status: 401,
      error: "DidResolutionFailed",
      message: error instanceof Error ? error.message : `Failed to resolve DID ${issuer}`,
    };
  }
  const matchingKeys = rawKeys.filter((entry) => entry.alg === alg);
  if (matchingKeys.length === 0) {
    return {
      ok: false,
      status: 401,
      error: "InvalidToken",
      message: `No ${alg} verification key found for ${issuer}`,
    };
  }
  let lastError: unknown;
  for (const keyEntry of matchingKeys) {
    try {
      const claims =
        keyEntry.alg === "ES256"
          ? await verifyEs256Jwt({
              token,
              publicKey: keyEntry.key,
              expectedIssuer: issuer,
              expectedAudience: params.expectedAudience,
              expectedLxm: params.expectedLxm,
              nowSec: params.nowSec,
              clockSkewSec: params.clockSkewSec,
            })
          : await verifyEs256kJwt({
              token,
              publicKeyBytes: keyEntry.publicKeyBytes,
              expectedIssuer: issuer,
              expectedAudience: params.expectedAudience,
              expectedLxm: params.expectedLxm,
              nowSec: params.nowSec,
              clockSkewSec: params.clockSkewSec,
            });
      if (typeof claims.jti === "string" && claims.jti.length > 0 && claims.exp !== undefined) {
        const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
        const clockSkewSec = params.clockSkewSec ?? 60;
        const fresh = recordServiceAuthJti(
          `${issuer}:${claims.jti}`,
          claims.exp + clockSkewSec,
          nowSec,
        );
        if (!fresh) {
          return {
            ok: false,
            status: 401,
            error: "ReplayedToken",
            message: "Service auth JWT jti has already been used",
          };
        }
      }
      return { ok: true, did: issuer, claims };
    } catch (error) {
      lastError = error;
    }
  }
  return {
    ok: false,
    status: 401,
    error: "InvalidToken",
    message: lastError instanceof Error ? lastError.message : "Service auth verification failed",
  };
}

export function normalizeKnotDid(knot: string): string {
  if (knot.startsWith("did:")) {
    return knot;
  }
  const withoutProtocol = knot.includes("://") ? new URL(knot).host : knot;
  return `did:web:${withoutProtocol}`;
}

export function validateKnotHostOrDid(knot: string): string | null {
  const trimmed = knot.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("did:web:") || trimmed.startsWith("did:plc:")) {
    try {
      resolveDidDocumentUrl(trimmed, "https://plc.directory");
      return trimmed;
    } catch {
      return null;
    }
  }
  try {
    const parsed = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }
    if (parsed.search || parsed.hash || (parsed.pathname !== "/" && parsed.pathname !== "")) {
      return null;
    }
    if (isDisallowedDidHost(parsed.hostname)) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

export function isDidAllowedByAdmission(params: {
  did: string;
  admission: SpindleAdmission;
  allowedDids: readonly string[];
}): boolean {
  switch (params.admission) {
    case "open":
      return true;
    case "allowlist":
      return params.allowedDids.includes(params.did);
    case "closed":
      return false;
  }
}

export function isCallerAuthorizedForRepo(params: {
  callerDid: string;
  repoDid: string;
  ownerDid?: string;
  repoAdmitted?: boolean;
  collaborators?: readonly string[];
  adminDids?: readonly string[];
  admission: SpindleAdmission;
  allowedDids: readonly string[];
  ownerOnly?: boolean;
}): boolean {
  if (params.adminDids?.includes(params.callerDid)) {
    return true;
  }
  const ownerDid = params.ownerDid ?? params.repoDid;
  if (params.callerDid === ownerDid) {
    return isDidAllowedByAdmission({
      did: params.callerDid,
      admission: params.admission,
      allowedDids: params.allowedDids,
    });
  }
  // Recognize org.tangled.repo.mintToken JWTs whose issuer is the repository DID itself
  if (params.callerDid === params.repoDid) {
    if (params.admission === "closed") {
      return false;
    }
    if (params.repoAdmitted) {
      return true;
    }
    return (
      isDidAllowedByAdmission({
        did: params.repoDid,
        admission: params.admission,
        allowedDids: params.allowedDids,
      }) ||
      isDidAllowedByAdmission({
        did: ownerDid,
        admission: params.admission,
        allowedDids: params.allowedDids,
      })
    );
  }
  if (params.ownerOnly) {
    return false;
  }
  return params.collaborators?.includes(params.callerDid) ?? false;
}
