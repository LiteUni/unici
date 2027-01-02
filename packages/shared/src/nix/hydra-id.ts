const asciiDigitMinCode = 48;
const asciiDigitMaxCode = 57;
export const maxHydraNumericId = 0x7fffffff;

export function isAsciiDigits(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < asciiDigitMinCode || code > asciiDigitMaxCode) {
      return false;
    }
  }
  return true;
}

export function toHydraNumericId(rawId: string): number {
  if (isAsciiDigits(rawId)) {
    const parsed = Number(rawId);
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maxHydraNumericId) {
      return parsed;
    }
  }
  // FNV-1a 32-bit masked to positive signed int for Hydra JSON numeric ID slots
  let hash = 0x811c9dc5;
  for (let index = 0; index < rawId.length; index += 1) {
    hash ^= rawId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const positive = hash & maxHydraNumericId;
  return positive === 0 ? 1 : positive;
}
