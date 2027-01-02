const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const hexDigits = "0123456789abcdef";

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(textEncoder.encode(text));
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function decodeBase64(input: string): Uint8Array<ArrayBuffer> {
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodeBase64Url(input: string): Uint8Array<ArrayBuffer> {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  if (input.includes("+") || input.includes("/") || input.includes("=")) {
    throw new Error("Invalid base64url input");
  }
  const remainder = input.length % 4;
  if (remainder === 1) {
    throw new Error("Invalid base64url length");
  }
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded =
    remainder === 0 ? normalized : normalized.padEnd(normalized.length + (4 - remainder), "=");
  return decodeBase64(padded);
}

export function encodeJsonBase64Url(value: unknown): string {
  return encodeBase64Url(encodeUtf8(JSON.stringify(value)));
}

export function decodeJsonBase64Url(input: string): unknown {
  return JSON.parse(decodeUtf8(decodeBase64Url(input))) as unknown;
}

export function encodeHex(bytes: Uint8Array): string {
  let result = "";
  for (const byte of bytes) {
    result += hexDigits[byte >> 4] ?? "0";
    result += hexDigits[byte & 0x0f] ?? "0";
  }
  return result;
}

function hexValue(codeUnit: number): number {
  if (codeUnit >= 48 && codeUnit <= 57) {
    return codeUnit - 48;
  }
  if (codeUnit >= 65 && codeUnit <= 70) {
    return codeUnit - 55;
  }
  if (codeUnit >= 97 && codeUnit <= 102) {
    return codeUnit - 87;
  }
  return -1;
}

export function decodeHex(input: string): Uint8Array<ArrayBuffer> {
  if (input.length % 2 !== 0) {
    throw new Error("Invalid hex length");
  }
  const bytes = new Uint8Array(input.length / 2);
  for (let i = 0; i < input.length; i += 2) {
    const high = hexValue(input.charCodeAt(i));
    const low = hexValue(input.charCodeAt(i + 1));
    if (high < 0 || low < 0) {
      throw new Error("Invalid hex character");
    }
    bytes[i / 2] = (high << 4) | low;
  }
  return bytes;
}

export function constantTimeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  const maxLength = Math.max(left.byteLength, right.byteLength);
  let diff = left.byteLength ^ right.byteLength;
  for (let i = 0; i < maxLength; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function encodeBase58Btc(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    return "";
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.byteLength && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  let encoded = "";
  while (value > 0n) {
    const digit = Number(value % 58n);
    encoded = (base58Alphabet[digit] ?? "1") + encoded;
    value /= 58n;
  }
  return "1".repeat(leadingZeros) + encoded;
}
