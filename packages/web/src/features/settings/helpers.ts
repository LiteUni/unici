export interface AccentValidationResult {
  valid: boolean;
  normalized: string | null;
  error: string | null;
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

export function validateAccentInput(raw: string): AccentValidationResult {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return {
      valid: false,
      normalized: null,
      error: "Enter a six-digit hex color such as #0067c0.",
    };
  }
  const value = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  if (value.length !== 7) {
    return {
      valid: false,
      normalized: null,
      error: "Use six hexadecimal digits, for example #0067c0.",
    };
  }
  for (let index = 1; index < 7; index += 1) {
    if (!isHexDigit(value.charCodeAt(index))) {
      return {
        valid: false,
        normalized: null,
        error: "Use only hexadecimal characters (0-9, a-f).",
      };
    }
  }
  return {
    valid: true,
    normalized: value,
    error: null,
  };
}

export function safeInstanceOriginUrl(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 92) {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
