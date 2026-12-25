const safeHtmlBrand = Symbol("safeHtml");

export interface SafeHtml {
  readonly [safeHtmlBrand]: true;
  readonly value: string;
}

export type HtmlValue =
  | SafeHtml
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly HtmlValue[];

export function isSafeHtml(value: unknown): value is SafeHtml {
  return typeof value === "object" && value !== null && safeHtmlBrand in value;
}

export function escapeHtml(input: string): string {
  let result = "";
  let lastIndex = 0;
  for (let index = 0; index < input.length; index += 1) {
    let replacement: string | null = null;
    switch (input.charCodeAt(index)) {
      case 38:
        replacement = "&amp;";
        break;
      case 60:
        replacement = "&lt;";
        break;
      case 62:
        replacement = "&gt;";
        break;
      case 34:
        replacement = "&quot;";
        break;
      case 39:
        replacement = "&#39;";
        break;
      default:
        break;
    }
    if (replacement !== null) {
      result += input.slice(lastIndex, index) + replacement;
      lastIndex = index + 1;
    }
  }
  return lastIndex === 0 ? input : result + input.slice(lastIndex);
}

export function rawHtml(value: string): SafeHtml {
  return { [safeHtmlBrand]: true, value };
}

function renderValue(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) {
    return "";
  }
  if (isSafeHtml(value)) {
    return value.value;
  }
  if (Array.isArray(value)) {
    let output = "";
    for (const item of value) {
      output += renderValue(item);
    }
    return output;
  }
  return escapeHtml(String(value));
}

export function html(strings: TemplateStringsArray, ...values: readonly HtmlValue[]): SafeHtml {
  let output = strings[0] ?? "";
  for (let index = 0; index < values.length; index += 1) {
    output += renderValue(values[index]);
    output += strings[index + 1] ?? "";
  }
  return rawHtml(output);
}

export function joinHtml(parts: readonly HtmlValue[], separator: SafeHtml | string = ""): SafeHtml {
  const sep = isSafeHtml(separator) ? separator.value : escapeHtml(separator);
  return rawHtml(parts.map(renderValue).join(sep));
}

function hasUnsafeControlOrBackslash(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 92) {
      return true;
    }
  }
  return false;
}

export function safeHref(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasUnsafeControlOrBackslash(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("/")) {
    // Reject protocol-relative URLs so links cannot redirect off-origin unexpectedly
    if (trimmed.startsWith("//")) {
      return null;
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return parsed.href;
}

export function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment);
}
