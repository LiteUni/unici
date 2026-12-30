import {
  decodeBase64,
  encodeBase64Url,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../shared/encoding.ts";
import { pkcs1ToPkcs8 } from "../crypto/jwt.ts";
import { assertSafePathSegment, normalizeExternalApiBaseUrl } from "../http/url.ts";
import type { BinaryCache, CacheResolveContext, CacheWriteCredentials } from "./binary-cache.ts";

export interface AtticCacheConfig {
  id: string;
  baseUrl: string;
  mainCache: string;
  prStagingCache?: string | null;
  publicKey?: string | null;
  priority?: number;
  jwtAlg?: "HS256" | "RS256";
  signingSecret?: string | null;
  signingPrivateKeyPem?: string | null;
  tokenTtlSec?: number;
  subjectPrefix?: string;
  allowPrStagingWrite?: boolean;
  allowInsecureLocalhost?: boolean;
}

function parsePemPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const lines = pem
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const header = lines[0];
  const footer = lines[lines.length - 1];
  if (header === "-----BEGIN PRIVATE KEY-----" && footer === "-----END PRIVATE KEY-----") {
    return decodeBase64(lines.slice(1, -1).join(""));
  }
  if (header === "-----BEGIN RSA PRIVATE KEY-----" && footer === "-----END RSA PRIVATE KEY-----") {
    return pkcs1ToPkcs8(decodeBase64(lines.slice(1, -1).join("")));
  }
  throw new Error("Attic RS256 signing key must be PKCS#8 or PKCS#1 RSA PEM");
}

async function signAtticJwt(params: {
  alg: "HS256" | "RS256";
  signingSecret: string | null;
  signingPrivateKeyPem: string | null;
  subject: string;
  cacheName: string;
  ttlSec: number;
  nowSec: number;
}): Promise<{ token: string; expiresAtSec: number }> {
  const expiresAtSec = params.nowSec + params.ttlSec;
  const headerPart = encodeJsonBase64Url({ alg: params.alg, typ: "JWT" });
  const payloadPart = encodeJsonBase64Url({
    sub: params.subject,
    iat: params.nowSec,
    exp: expiresAtSec,
    "https://jwt.attic.rs/v1": {
      caches: {
        [params.cacheName]: {
          r: 1,
          w: 1,
        },
      },
    },
  });
  const signingInput = encodeUtf8(`${headerPart}.${payloadPart}`);
  if (params.alg === "HS256") {
    if (!params.signingSecret) {
      throw new Error("Attic HS256 token minting requires signingSecret");
    }
    const key = await crypto.subtle.importKey(
      "raw",
      encodeUtf8(params.signingSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, signingInput);
    return {
      token: `${headerPart}.${payloadPart}.${encodeBase64Url(new Uint8Array(sig))}`,
      expiresAtSec,
    };
  }
  if (!params.signingPrivateKeyPem) {
    throw new Error("Attic RS256 token minting requires signingPrivateKeyPem");
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    parsePemPkcs8(params.signingPrivateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, signingInput);
  return {
    token: `${headerPart}.${payloadPart}.${encodeBase64Url(new Uint8Array(sig))}`,
    expiresAtSec,
  };
}

export function createAtticCache(config: AtticCacheConfig): BinaryCache {
  const baseUrl = normalizeExternalApiBaseUrl(config.baseUrl, `attic cache ${config.id}`, {
    allowInsecureLocalhost: config.allowInsecureLocalhost,
  });
  const mainCache = assertSafePathSegment(config.mainCache, "attic mainCache");
  const prStagingCache = config.prStagingCache
    ? assertSafePathSegment(config.prStagingCache, "attic prStagingCache")
    : null;
  if (prStagingCache !== null && prStagingCache === mainCache) {
    throw new Error("Attic prStagingCache must be distinct from mainCache");
  }
  const alg = config.jwtAlg ?? "HS256";
  const signingSecret = config.signingSecret?.trim() || null;
  const signingPrivateKeyPem = config.signingPrivateKeyPem?.trim() || null;
  const hasSigningKey = alg === "HS256" ? signingSecret !== null : signingPrivateKeyPem !== null;
  const ttlSec = Math.min(Math.max(config.tokenTtlSec ?? 900, 60), 3600);
  const subjectPrefix = config.subjectPrefix ?? "unici";
  const priority = config.priority ?? 50;
  const publicKey = config.publicKey ?? null;

  return {
    id: config.id,
    kind: "attic",
    priority,
    publicKey,

    resolveReadUrls(ctx: CacheResolveContext): string[] {
      const urls: string[] = [];
      if (prStagingCache !== null && ctx.prNumber !== null && ctx.prNumber !== undefined) {
        urls.push(`${baseUrl}/${prStagingCache}`);
      }
      urls.push(`${baseUrl}/${mainCache}`);
      return urls;
    },

    async issueWriteCredentials(ctx: CacheResolveContext): Promise<CacheWriteCredentials | null> {
      if (!hasSigningKey) {
        return null;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (
        ctx.trustTier === "trusted_only" &&
        ctx.isMainRef &&
        (ctx.prNumber === null || ctx.prNumber === undefined)
      ) {
        const { token, expiresAtSec } = await signAtticJwt({
          alg,
          signingSecret,
          signingPrivateKeyPem,
          subject: `${subjectPrefix}:main`,
          cacheName: config.mainCache,
          ttlSec,
          nowSec,
        });
        return {
          cacheId: config.id,
          kind: "attic",
          endpoint: baseUrl,
          cacheName: config.mainCache,
          token,
          expiresAtSec,
          scope: "main",
        };
      }
      if (
        config.allowPrStagingWrite &&
        prStagingCache !== null &&
        config.prStagingCache &&
        ctx.prNumber !== null &&
        ctx.prNumber !== undefined
      ) {
        const { token, expiresAtSec } = await signAtticJwt({
          alg,
          signingSecret,
          signingPrivateKeyPem,
          subject: `${subjectPrefix}:pr:${ctx.prNumber}`,
          cacheName: config.prStagingCache,
          ttlSec,
          nowSec,
        });
        return {
          cacheId: config.id,
          kind: "attic",
          endpoint: baseUrl,
          cacheName: config.prStagingCache,
          token,
          expiresAtSec,
          scope: "pr_staging",
        };
      }
      return null;
    },
  };
}
