import { encodeUtf8 } from "../../shared/encoding.ts";

export type CborValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue };

export interface CborDecodeLimits {
  maxBytes?: number;
  maxDepth?: number;
  maxItems?: number;
  maxStringBytes?: number;
}

const defaultMaxCborBytes = 2 * 1024 * 1024;
const defaultMaxCborDepth = 32;
const defaultMaxCborItems = 10_000;
const defaultMaxStringBytes = 1024 * 1024;
const maxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  if (left.byteLength !== right.byteLength) {
    return left.byteLength - right.byteLength;
  }
  for (let i = 0; i < left.byteLength; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function pushTypeAndArgument(out: Uint8Array[], majorType: number, value: bigint): void {
  const highBits = majorType << 5;
  if (value < 24n) {
    out.push(new Uint8Array([highBits | Number(value)]));
    return;
  }
  if (value <= 0xffn) {
    out.push(new Uint8Array([highBits | 24, Number(value)]));
    return;
  }
  if (value <= 0xffffn) {
    const n = Number(value);
    out.push(new Uint8Array([highBits | 25, (n >> 8) & 0xff, n & 0xff]));
    return;
  }
  if (value <= 0xffffffffn) {
    const n = Number(value);
    out.push(
      new Uint8Array([
        highBits | 26,
        (n >>> 24) & 0xff,
        (n >>> 16) & 0xff,
        (n >>> 8) & 0xff,
        n & 0xff,
      ]),
    );
    return;
  }
  if (value <= 0xffffffffffffffffn) {
    const buf = new Uint8Array(9);
    buf[0] = highBits | 27;
    new DataView(buf.buffer).setBigUint64(1, value, false);
    out.push(buf);
    return;
  }
  throw new Error("CBOR integer exceeds 64-bit unsigned range");
}

function encodeValueInto(out: Uint8Array[], value: CborValue, depth: number): void {
  if (depth > defaultMaxCborDepth) {
    throw new Error("CBOR encode depth exceeded");
  }
  if (value === null) {
    out.push(new Uint8Array([0xf6]));
    return;
  }
  if (typeof value === "boolean") {
    out.push(new Uint8Array([value ? 0xf5 : 0xf4]));
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("DAG-CBOR does not allow NaN or Infinity");
    }
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      if (value >= 0) {
        pushTypeAndArgument(out, 0, BigInt(value));
      } else {
        pushTypeAndArgument(out, 1, BigInt(-1 - value));
      }
      return;
    }
    // DAG-CBOR encodes non-integer floats strictly as IEEE 754 float64
    const floatBytes = new Uint8Array(9);
    floatBytes[0] = 0xfb;
    new DataView(floatBytes.buffer).setFloat64(1, value, false);
    out.push(floatBytes);
    return;
  }
  if (typeof value === "string") {
    const utf8 = encodeUtf8(value);
    pushTypeAndArgument(out, 3, BigInt(utf8.byteLength));
    out.push(utf8);
    return;
  }
  if (value instanceof Uint8Array) {
    pushTypeAndArgument(out, 2, BigInt(value.byteLength));
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    pushTypeAndArgument(out, 4, BigInt(value.length));
    for (const item of value) {
      encodeValueInto(out, item, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    const entries: Array<{ keyBytes: Uint8Array; val: CborValue }> = [];
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined) {
        continue;
      }
      entries.push({ keyBytes: encodeUtf8(key), val });
    }
    entries.sort((left, right) => compareBytes(left.keyBytes, right.keyBytes));
    pushTypeAndArgument(out, 5, BigInt(entries.length));
    for (const entry of entries) {
      pushTypeAndArgument(out, 3, BigInt(entry.keyBytes.byteLength));
      out.push(entry.keyBytes);
      encodeValueInto(out, entry.val, depth + 1);
    }
    return;
  }
  throw new Error(`Unsupported CBOR value type: ${typeof value}`);
}

export function encodeDagCbor(value: CborValue): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  encodeValueInto(chunks, value, 0);
  let totalBytes = 0;
  for (const chunk of chunks) {
    totalBytes += chunk.byteLength;
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

interface DecoderState {
  bytes: Uint8Array;
  view: DataView;
  offset: number;
  itemsSeen: number;
  maxDepth: number;
  maxItems: number;
  maxStringBytes: number;
}

function readArgument(state: DecoderState, additionalInfo: number): bigint {
  if (additionalInfo < 24) {
    return BigInt(additionalInfo);
  }
  if (additionalInfo === 24) {
    if (state.offset + 1 > state.bytes.byteLength) {
      throw new Error("Truncated CBOR uint8");
    }
    const val = state.bytes[state.offset]!;
    state.offset += 1;
    if (val < 24) {
      throw new Error("Non-canonical CBOR integer encoding");
    }
    return BigInt(val);
  }
  if (additionalInfo === 25) {
    if (state.offset + 2 > state.bytes.byteLength) {
      throw new Error("Truncated CBOR uint16");
    }
    const val = state.view.getUint16(state.offset, false);
    state.offset += 2;
    if (val <= 0xff) {
      throw new Error("Non-canonical CBOR integer encoding");
    }
    return BigInt(val);
  }
  if (additionalInfo === 26) {
    if (state.offset + 4 > state.bytes.byteLength) {
      throw new Error("Truncated CBOR uint32");
    }
    const val = state.view.getUint32(state.offset, false);
    state.offset += 4;
    if (val <= 0xffff) {
      throw new Error("Non-canonical CBOR integer encoding");
    }
    return BigInt(val);
  }
  if (additionalInfo === 27) {
    if (state.offset + 8 > state.bytes.byteLength) {
      throw new Error("Truncated CBOR uint64");
    }
    const val = state.view.getBigUint64(state.offset, false);
    state.offset += 8;
    if (val <= 0xffffffffn) {
      throw new Error("Non-canonical CBOR integer encoding");
    }
    return val;
  }
  throw new Error(`Unsupported CBOR additional info: ${additionalInfo}`);
}

function readBoundedLength(state: DecoderState, additionalInfo: number, maxLen: number): number {
  const arg = readArgument(state, additionalInfo);
  if (arg > BigInt(maxLen)) {
    throw new Error(`CBOR item length exceeds limit of ${maxLen}`);
  }
  return Number(arg);
}

function decodeValueFrom(state: DecoderState, depth: number): CborValue {
  if (depth > state.maxDepth) {
    throw new Error(`CBOR nesting depth exceeds limit of ${state.maxDepth}`);
  }
  state.itemsSeen += 1;
  if (state.itemsSeen > state.maxItems) {
    throw new Error(`CBOR item count exceeds limit of ${state.maxItems}`);
  }
  if (state.offset >= state.bytes.byteLength) {
    throw new Error("Unexpected end of CBOR input");
  }
  const initial = state.bytes[state.offset]!;
  state.offset += 1;
  const majorType = initial >> 5;
  const additionalInfo = initial & 0x1f;

  if (majorType === 0) {
    const val = readArgument(state, additionalInfo);
    if (val > maxSafeBigInt) {
      throw new Error("CBOR integer exceeds JavaScript safe integer range");
    }
    return Number(val);
  }
  if (majorType === 1) {
    const val = readArgument(state, additionalInfo);
    if (val > maxSafeBigInt - 1n) {
      throw new Error("CBOR negative integer exceeds JavaScript safe integer range");
    }
    return -1 - Number(val);
  }
  if (majorType === 2) {
    const length = readBoundedLength(state, additionalInfo, state.maxStringBytes);
    if (state.offset + length > state.bytes.byteLength) {
      throw new Error("Truncated CBOR byte string");
    }
    const slice = state.bytes.slice(state.offset, state.offset + length);
    state.offset += length;
    return slice;
  }
  if (majorType === 3) {
    const length = readBoundedLength(state, additionalInfo, state.maxStringBytes);
    if (state.offset + length > state.bytes.byteLength) {
      throw new Error("Truncated CBOR text string");
    }
    const slice = state.bytes.subarray(state.offset, state.offset + length);
    state.offset += length;
    return strictUtf8Decoder.decode(slice);
  }
  if (majorType === 4) {
    const length = readBoundedLength(state, additionalInfo, state.maxItems);
    const items: CborValue[] = [];
    for (let i = 0; i < length; i += 1) {
      items.push(decodeValueFrom(state, depth + 1));
    }
    return items;
  }
  if (majorType === 5) {
    const length = readBoundedLength(state, additionalInfo, state.maxItems);
    const result: Record<string, CborValue> = {};
    const seenKeys = new Set<string>();
    for (let i = 0; i < length; i += 1) {
      const key = decodeValueFrom(state, depth + 1);
      if (typeof key !== "string") {
        throw new Error("DAG-CBOR map keys must be strings");
      }
      if (key === "__proto__") {
        throw new Error("Forbidden __proto__ key in CBOR map");
      }
      if (seenKeys.has(key)) {
        throw new Error(`Duplicate CBOR map key: ${key}`);
      }
      seenKeys.add(key);
      const val = decodeValueFrom(state, depth + 1);
      Object.defineProperty(result, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }
  if (majorType === 7) {
    if (additionalInfo === 20) {
      return false;
    }
    if (additionalInfo === 21) {
      return true;
    }
    if (additionalInfo === 22) {
      return null;
    }
    if (additionalInfo === 27) {
      if (state.offset + 8 > state.bytes.byteLength) {
        throw new Error("Truncated CBOR float64");
      }
      const val = state.view.getFloat64(state.offset, false);
      state.offset += 8;
      if (!Number.isFinite(val)) {
        throw new Error("DAG-CBOR does not allow NaN or Infinity");
      }
      return val;
    }
    throw new Error(`Unsupported CBOR simple/float value: ${additionalInfo}`);
  }
  throw new Error(`Unsupported CBOR major type: ${majorType}`);
}

function createDecoderState(bytes: Uint8Array, limits?: CborDecodeLimits): DecoderState {
  const maxBytes = limits?.maxBytes ?? defaultMaxCborBytes;
  if (bytes.byteLength > maxBytes) {
    throw new Error(`CBOR payload exceeds limit of ${maxBytes} bytes`);
  }
  return {
    bytes,
    view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    offset: 0,
    itemsSeen: 0,
    maxDepth: limits?.maxDepth ?? defaultMaxCborDepth,
    maxItems: limits?.maxItems ?? defaultMaxCborItems,
    maxStringBytes: limits?.maxStringBytes ?? defaultMaxStringBytes,
  };
}

function isPlainRecord(value: CborValue): value is Record<string, CborValue> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

export function decodeDagCbor(bytes: Uint8Array, limits?: CborDecodeLimits): CborValue {
  const state = createDecoderState(bytes, limits);
  const value = decodeValueFrom(state, 0);
  if (state.offset !== bytes.byteLength) {
    throw new Error("Trailing bytes after CBOR value");
  }
  return value;
}

export function encodeAtprotoEventFrame(
  header: Record<string, CborValue>,
  body: Record<string, CborValue>,
): Uint8Array<ArrayBuffer> {
  const headerBytes = encodeDagCbor(header);
  const bodyBytes = encodeDagCbor(body);
  const combined = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  combined.set(headerBytes, 0);
  combined.set(bodyBytes, headerBytes.byteLength);
  return combined;
}

export function decodeAtprotoEventFrame(
  bytes: Uint8Array,
  limits?: CborDecodeLimits,
): { header: Record<string, CborValue>; body: Record<string, CborValue> } {
  const state = createDecoderState(bytes, limits);
  const header = decodeValueFrom(state, 0);
  const body = decodeValueFrom(state, 0);
  if (state.offset !== bytes.byteLength) {
    throw new Error("Trailing bytes after ATProto event frame");
  }
  if (!isPlainRecord(header) || !isPlainRecord(body)) {
    throw new Error("ATProto event frame header and body must be CBOR maps");
  }
  return { header, body };
}
