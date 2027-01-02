import { decodeUtf8, encodeUtf8 } from "../../shared/encoding.ts";
import type { LoadedConfig } from "../config/config.ts";

const hkdfSalt = encodeUtf8("unici-spindle-secrets-v1");
const hkdfInfo = encodeUtf8("aes-256-gcm");
const ivByteLength = 12;

export interface SealedSecret {
  ciphertext: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
}

export function resolveSpindleSecretMaster(
  config: Pick<LoadedConfig, "spindle" | "claimSecret">,
): string | null {
  return config.spindle.privateKeyJwk ?? config.claimSecret ?? null;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

// Length-prefix both UTF-8 fields so distinct (repoDid, secretKey) pairs never share AAD
function buildSecretAad(repoDid: string, secretKey: string): Uint8Array<ArrayBuffer> {
  const repoBytes = encodeUtf8(repoDid);
  const keyBytes = encodeUtf8(secretKey);
  const out = new Uint8Array(8 + repoBytes.byteLength + keyBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, repoBytes.byteLength, false);
  out.set(repoBytes, 4);
  const keyOffset = 4 + repoBytes.byteLength;
  view.setUint32(keyOffset, keyBytes.byteLength, false);
  out.set(keyBytes, keyOffset + 4);
  return out;
}

export async function deriveSpindleSecretKey(masterSecret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey("raw", encodeUtf8(masterSecret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: hkdfSalt, info: hkdfInfo },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSpindleSecret(params: {
  masterSecret: string;
  repoDid: string;
  secretKey: string;
  plaintext: string;
}): Promise<SealedSecret> {
  const key = await deriveSpindleSecretKey(params.masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(ivByteLength));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildSecretAad(params.repoDid, params.secretKey),
    },
    key,
    encodeUtf8(params.plaintext),
  );
  return {
    ciphertext: new Uint8Array(encrypted),
    iv,
  };
}

export async function decryptSpindleSecret(params: {
  masterSecret: string;
  repoDid: string;
  secretKey: string;
  ciphertext: Uint8Array;
  iv: Uint8Array;
}): Promise<string> {
  const key = await deriveSpindleSecretKey(params.masterSecret);
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBufferBytes(params.iv),
      additionalData: buildSecretAad(params.repoDid, params.secretKey),
    },
    key,
    toArrayBufferBytes(params.ciphertext),
  );
  return decodeUtf8(new Uint8Array(decrypted));
}
