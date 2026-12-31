import * as v from "valibot";
import { decodeJsonBase64Url, encodeBase64Url } from "../../../shared/encoding.ts";
import type { SpindleAdmission } from "../../config/config.ts";
import type { JwtClaims } from "../../crypto/jwt.ts";
import { verifyEs256Jwt } from "../../crypto/jwt.ts";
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

const didDocumentSchema = v.looseObject({
  id: v.string(),
  verificationMethod: v.optional(v.array(verificationMethodSchema), []),
});

const unverifiedIssSchema = v.looseObject({
  iss: v.pipe(v.string(), v.minLength(1)),
});

interface CachedDidKeys {
  keys: CryptoKey[];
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

async function importP256MultibaseKey(publicKeyMultibase: string): Promise<CryptoKey | null> {
  if (!publicKeyMultibase.startsWith("z")) {
    return null;
  }
  const decoded = decodeBase58Btc(publicKeyMultibase.slice(1));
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
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, true, [
    "verify",
  ]);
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

export type DidKeyResolver = (did: string) => Promise<CryptoKey[]>;

const textDecoder = new TextDecoder();

export function createDidResolver(options: {
  plcDirectoryUrl: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  fetchTimeoutMs?: number;
  allowedDidWebHosts?: readonly string[];
  allowInsecureLocalhost?: boolean;
}): DidKeyResolver {
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheTtlMs = options.cacheTtlMs ?? defaultDidCacheTtlMs;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? defaultDidFetchTimeoutMs;
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? false;
  const allowedHosts = options.allowedDidWebHosts
    ? new Set(options.allowedDidWebHosts.map((host) => host.toLowerCase()))
    : null;

  return async (did: string): Promise<CryptoKey[]> => {
    if (did.startsWith("did:key:")) {
      const key = await importP256MultibaseKey(did.slice("did:key:".length));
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

    const docUrl = resolveDidDocumentUrl(did, options.plcDirectoryUrl, allowInsecureLocalhost);
    if (did.startsWith("did:web:") && allowedHosts !== null) {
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
      throw new Error(`Failed to resolve DID ${did}: HTTP ${response.status}`);
    }
    const bodyResult = await readBoundedBytes(response, maxDidDocumentBytes, "DID document");
    if (!bodyResult.ok) {
      throw new Error(`Failed to resolve DID ${did}: ${bodyResult.error}`);
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(textDecoder.decode(bodyResult.value));
    } catch {
      throw new Error(`Failed to parse DID document for ${did}`);
    }
    const parsed = v.parse(didDocumentSchema, rawJson);
    if (parsed.id !== did) {
      throw new Error(`DID document id mismatch: expected ${did}, got ${parsed.id}`);
    }

    // Accept only the ATProto signing verification method owned by this DID
    const keys: CryptoKey[] = [];
    for (const method of parsed.verificationMethod) {
      if (
        (method.id !== `${did}#atproto` && method.id !== "#atproto") ||
        method.controller !== did
      ) {
        continue;
      }
      if (
        method.publicKeyJwk &&
        method.publicKeyJwk.kty === "EC" &&
        method.publicKeyJwk.crv === "P-256"
      ) {
        const imported = await crypto.subtle.importKey(
          "jwk",
          method.publicKeyJwk as JsonWebKey,
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["verify"],
        );
        keys.push(imported);
        continue;
      }
      if (method.publicKeyMultibase) {
        const imported = await importP256MultibaseKey(method.publicKeyMultibase);
        if (imported) {
          keys.push(imported);
        }
      }
    }
    if (keys.length === 0) {
      throw new Error(`No ES256 #atproto verification key found for ${did}`);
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

function peekJwtIssuer(token: string): string {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new Error("Malformed JWT: expected 3 segments");
  }
  const parsed = v.parse(unverifiedIssSchema, decodeJsonBase64Url(parts[1]));
  return parsed.iss;
}

export type ServiceAuthResult =
  | { ok: true; did: string; claims: JwtClaims }
  | { ok: false; status: 401; error: string; message: string };

export async function verifySpindleServiceAuth(params: {
  authorizationHeader: string | undefined;
  expectedAudience: string;
  expectedLxm: string;
  resolveDidKeys: DidKeyResolver;
  nowSec?: number;
  clockSkewSec?: number;
}): Promise<ServiceAuthResult> {
  const token = extractBearerToken(params.authorizationHeader);
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: "AuthRequired",
      message: "Missing Bearer service auth JWT",
    };
  }
  let issuer: string;
  try {
    issuer = peekJwtIssuer(token);
  } catch (error) {
    return {
      ok: false,
      status: 401,
      error: "InvalidToken",
      message: error instanceof Error ? error.message : "Malformed service auth JWT",
    };
  }
  let keys: CryptoKey[];
  try {
    keys = await params.resolveDidKeys(issuer);
  } catch (error) {
    return {
      ok: false,
      status: 401,
      error: "DidResolutionFailed",
      message: error instanceof Error ? error.message : `Failed to resolve DID ${issuer}`,
    };
  }
  let lastError: unknown;
  for (const key of keys) {
    try {
      const claims = await verifyEs256Jwt({
        token,
        publicKey: key,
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
  collaborators?: readonly string[];
  adminDids?: readonly string[];
  admission: SpindleAdmission;
  allowedDids: readonly string[];
  ownerOnly?: boolean;
}): boolean {
  if (params.adminDids?.includes(params.callerDid)) {
    return true;
  }
  const isOwner = params.callerDid === params.repoDid;
  if (isOwner) {
    return isDidAllowedByAdmission({
      did: params.callerDid,
      admission: params.admission,
      allowedDids: params.allowedDids,
    });
  }
  if (params.ownerOnly) {
    return false;
  }
  return params.collaborators?.includes(params.callerDid) ?? false;
}
