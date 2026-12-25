import * as v from "valibot";
import {
  constantTimeEqualBytes,
  decodeBase64Url,
  decodeHex,
  decodeJsonBase64Url,
  encodeBase64Url,
  encodeHex,
  encodeJsonBase64Url,
  encodeUtf8,
} from "../../shared/encoding.ts";

const webhookSignaturePrefix = "sha256=";

const claimPayloadSchema = v.object({
  attemptId: v.pipe(v.string(), v.minLength(1)),
  exp: v.pipe(v.number(), v.integer()),
});

export type ClaimTokenPayload = v.InferOutput<typeof claimPayloadSchema>;

export type VerifyClaimTokenResult =
  | { valid: true; payload: ClaimTokenPayload }
  | { valid: false; reason: "malformed" | "invalid_signature" | "expired" };

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encodeUtf8(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function computeHmacSha256(
  data: Uint8Array<ArrayBuffer>,
  secret: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(signature);
}

export async function signGitHubWebhookPayload(params: {
  payload: string | Uint8Array;
  secret: string;
}): Promise<string> {
  const data =
    typeof params.payload === "string"
      ? encodeUtf8(params.payload)
      : new Uint8Array(params.payload);
  const mac = await computeHmacSha256(data, params.secret);
  return `${webhookSignaturePrefix}${encodeHex(mac)}`;
}

export async function verifyGitHubWebhookSignature(params: {
  payload: string | Uint8Array;
  signatureHeader: string | null | undefined;
  secret: string;
}): Promise<boolean> {
  const header = params.signatureHeader;
  if (!header || !header.startsWith(webhookSignaturePrefix)) {
    return false;
  }
  const hexDigest = header.slice(webhookSignaturePrefix.length);
  let provided: Uint8Array<ArrayBuffer>;
  try {
    provided = decodeHex(hexDigest);
  } catch {
    return false;
  }
  const data =
    typeof params.payload === "string"
      ? encodeUtf8(params.payload)
      : new Uint8Array(params.payload);
  const expected = await computeHmacSha256(data, params.secret);
  return constantTimeEqualBytes(expected, provided);
}

export async function signClaimToken(params: {
  attemptId: string;
  exp: number;
  secret: string;
}): Promise<string> {
  const payload: ClaimTokenPayload = {
    attemptId: params.attemptId,
    exp: params.exp,
  };
  const encodedPayload = encodeJsonBase64Url(payload);
  const signature = await computeHmacSha256(encodeUtf8(encodedPayload), params.secret);
  return `${encodedPayload}.${encodeBase64Url(signature)}`;
}

export async function verifyClaimToken(params: {
  token: string;
  secret: string;
  nowSec?: number;
}): Promise<VerifyClaimTokenResult> {
  const parts = params.token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed" };
  }
  const [encodedPayload, encodedSignature] = parts;
  if (!encodedPayload || !encodedSignature) {
    return { valid: false, reason: "malformed" };
  }
  let providedSignature: Uint8Array<ArrayBuffer>;
  try {
    providedSignature = decodeBase64Url(encodedSignature);
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const expectedSignature = await computeHmacSha256(encodeUtf8(encodedPayload), params.secret);
  if (!constantTimeEqualBytes(expectedSignature, providedSignature)) {
    return { valid: false, reason: "invalid_signature" };
  }
  let decodedPayload: unknown;
  try {
    decodedPayload = decodeJsonBase64Url(encodedPayload);
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const parsed = v.safeParse(claimPayloadSchema, decodedPayload);
  if (!parsed.success) {
    return { valid: false, reason: "malformed" };
  }
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (parsed.output.exp <= nowSec) {
    return { valid: false, reason: "expired" };
  }
  return { valid: true, payload: parsed.output };
}
