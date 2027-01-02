const fieldPrime = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const curveOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const generatorX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const generatorY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
// secp256k1 satisfies p ≡ 3 (mod 4), allowing direct modular square root recovery
const sqrtExponent = (fieldPrime + 1n) >> 2n;

export interface Secp256k1Point {
  x: bigint;
  y: bigint;
}

interface JacobianPoint {
  x: bigint;
  y: bigint;
  z: bigint;
}

const infinityPoint: JacobianPoint = { x: 0n, y: 1n, z: 0n };

function mod(value: bigint, modulus: bigint): bigint {
  const result = value % modulus;
  return result >= 0n ? result : result + modulus;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let current = mod(base, modulus);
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

function modInverse(value: bigint, modulus: bigint): bigint {
  const normalized = mod(value, modulus);
  if (normalized === 0n) {
    throw new Error("Cannot invert zero");
  }
  let oldR = normalized;
  let r = modulus;
  let oldS = 1n;
  let s = 0n;
  while (r !== 0n) {
    const quotient = oldR / r;
    [oldR, r] = [r, oldR - quotient * r];
    [oldS, s] = [s, oldS - quotient * s];
  }
  if (oldR !== 1n) {
    throw new Error("Value is not invertible");
  }
  return mod(oldS, modulus);
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function isOnCurve(x: bigint, y: bigint): boolean {
  if (x < 0n || x >= fieldPrime || y < 0n || y >= fieldPrime) {
    return false;
  }
  const lhs = (y * y) % fieldPrime;
  const rhs = (x * x * x + 7n) % fieldPrime;
  return lhs === rhs;
}

export function decompressSecp256k1PublicKey(bytes: Uint8Array): Secp256k1Point | null {
  if (bytes.byteLength === 33) {
    const prefix = bytes[0];
    if (prefix !== 0x02 && prefix !== 0x03) {
      return null;
    }
    const x = bytesToBigInt(bytes.subarray(1, 33));
    if (x >= fieldPrime) {
      return null;
    }
    const rhs = (x * x * x + 7n) % fieldPrime;
    let y = modPow(rhs, sqrtExponent, fieldPrime);
    if ((y * y) % fieldPrime !== rhs) {
      return null;
    }
    const wantOdd = prefix === 0x03;
    if (((y & 1n) === 1n) !== wantOdd) {
      y = fieldPrime - y;
    }
    return isOnCurve(x, y) ? { x, y } : null;
  }
  if (bytes.byteLength === 65 && bytes[0] === 0x04) {
    const x = bytesToBigInt(bytes.subarray(1, 33));
    const y = bytesToBigInt(bytes.subarray(33, 65));
    return isOnCurve(x, y) ? { x, y } : null;
  }
  return null;
}

function pointDouble(point: JacobianPoint): JacobianPoint {
  if (point.z === 0n || point.y === 0n) {
    return infinityPoint;
  }
  // secp256k1 has curve parameter a = 0, simplifying Jacobian doubling formulas
  const ySq = (point.y * point.y) % fieldPrime;
  const s = (4n * point.x * ySq) % fieldPrime;
  const m = (3n * point.x * point.x) % fieldPrime;
  const x3 = mod(m * m - 2n * s, fieldPrime);
  const y3 = mod(m * (s - x3) - 8n * ySq * ySq, fieldPrime);
  const z3 = (2n * point.y * point.z) % fieldPrime;
  return { x: x3, y: y3, z: z3 };
}

function pointAdd(left: JacobianPoint, right: JacobianPoint): JacobianPoint {
  if (left.z === 0n) {
    return right;
  }
  if (right.z === 0n) {
    return left;
  }
  const z1Sq = (left.z * left.z) % fieldPrime;
  const z2Sq = (right.z * right.z) % fieldPrime;
  const u1 = (left.x * z2Sq) % fieldPrime;
  const u2 = (right.x * z1Sq) % fieldPrime;
  const s1 = (left.y * z2Sq * right.z) % fieldPrime;
  const s2 = (right.y * z1Sq * left.z) % fieldPrime;
  if (u1 === u2) {
    return s1 === s2 ? pointDouble(left) : infinityPoint;
  }
  const h = mod(u2 - u1, fieldPrime);
  const r = mod(s2 - s1, fieldPrime);
  const hSq = (h * h) % fieldPrime;
  const hCu = (hSq * h) % fieldPrime;
  const u1hSq = (u1 * hSq) % fieldPrime;
  const x3 = mod(r * r - hCu - 2n * u1hSq, fieldPrime);
  const y3 = mod(r * (u1hSq - x3) - s1 * hCu, fieldPrime);
  const z3 = (h * left.z * right.z) % fieldPrime;
  return { x: x3, y: y3, z: z3 };
}

function scalarMul(scalar: bigint, base: Secp256k1Point): JacobianPoint {
  let k = mod(scalar, curveOrder);
  if (k === 0n) {
    return infinityPoint;
  }
  let result = infinityPoint;
  let addend: JacobianPoint = { x: base.x, y: base.y, z: 1n };
  while (k > 0n) {
    if ((k & 1n) === 1n) {
      result = pointAdd(result, addend);
    }
    addend = pointDouble(addend);
    k >>= 1n;
  }
  return result;
}

function readDerLength(bytes: Uint8Array, offset: number): { length: number; next: number } | null {
  const first = bytes[offset];
  if (first === undefined) {
    return null;
  }
  if ((first & 0x80) === 0) {
    return { length: first, next: offset + 1 };
  }
  const lengthBytes = first & 0x7f;
  if (lengthBytes === 0 || lengthBytes > 2 || offset + 1 + lengthBytes > bytes.byteLength) {
    return null;
  }
  let length = 0;
  for (let i = 0; i < lengthBytes; i += 1) {
    length = (length << 8) | (bytes[offset + 1 + i] ?? 0);
  }
  if (length < 0x80 || (lengthBytes === 2 && length < 0x100)) {
    return null;
  }
  return { length, next: offset + 1 + lengthBytes };
}

function readDerPositiveInteger(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { value: bigint; next: number } | null {
  if (offset >= end || bytes[offset] !== 0x02) {
    return null;
  }
  const lenInfo = readDerLength(bytes, offset + 1);
  if (!lenInfo || lenInfo.length === 0 || lenInfo.next + lenInfo.length > end) {
    return null;
  }
  const intBytes = bytes.subarray(lenInfo.next, lenInfo.next + lenInfo.length);
  const first = intBytes[0] ?? 0;
  // Reject negative integers and non-minimal leading zero padding per DER rules
  if ((first & 0x80) !== 0) {
    return null;
  }
  if (first === 0x00 && (intBytes.byteLength === 1 || ((intBytes[1] ?? 0) & 0x80) === 0)) {
    return null;
  }
  return { value: bytesToBigInt(intBytes), next: lenInfo.next + lenInfo.length };
}

export function decodeSecp256k1Signature(signature: Uint8Array): { r: bigint; s: bigint } | null {
  let r: bigint;
  let s: bigint;
  if (signature.byteLength === 64) {
    r = bytesToBigInt(signature.subarray(0, 32));
    s = bytesToBigInt(signature.subarray(32, 64));
  } else if (signature.byteLength >= 8 && signature[0] === 0x30) {
    const seqLen = readDerLength(signature, 1);
    if (!seqLen || seqLen.next + seqLen.length !== signature.byteLength) {
      return null;
    }
    const rPart = readDerPositiveInteger(signature, seqLen.next, signature.byteLength);
    if (!rPart) {
      return null;
    }
    const sPart = readDerPositiveInteger(signature, rPart.next, signature.byteLength);
    if (!sPart || sPart.next !== signature.byteLength) {
      return null;
    }
    r = rPart.value;
    s = sPart.value;
  } else {
    return null;
  }
  if (r < 1n || r >= curveOrder || s < 1n || s >= curveOrder) {
    return null;
  }
  return { r, s };
}

export async function verifySecp256k1Sha256(
  publicKeyBytes: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const publicKey = decompressSecp256k1PublicKey(publicKeyBytes);
  if (!publicKey) {
    return false;
  }
  const parsedSig = decodeSecp256k1Signature(signature);
  if (!parsedSig) {
    return false;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBufferBytes(message)));
  const e = bytesToBigInt(digest);
  const w = modInverse(parsedSig.s, curveOrder);
  const u1 = (e * w) % curveOrder;
  const u2 = (parsedSig.r * w) % curveOrder;
  const point = pointAdd(scalarMul(u1, { x: generatorX, y: generatorY }), scalarMul(u2, publicKey));
  if (point.z === 0n) {
    return false;
  }
  const zInvSq = modInverse((point.z * point.z) % fieldPrime, fieldPrime);
  const x1 = (point.x * zInvSq) % fieldPrime;
  return x1 % curveOrder === parsedSig.r;
}
