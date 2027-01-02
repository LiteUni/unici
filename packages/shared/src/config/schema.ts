import * as v from "valibot";

export const uniciEvalConfigSchema = v.strictObject({
  attr_roots: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), [
    "hydraJobs",
    "checks",
    "packages",
  ]),
});

export const uniciFallbackConfigSchema = v.strictObject({
  enabled: v.optional(v.boolean(), false),
  exclude_workflows: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), []),
  triggers: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), []),
  systems: v.optional(v.array(v.pipe(v.string(), v.minLength(1))), []),
  command: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
});

export const uniciConfigSchema = v.strictObject({
  eval: v.optional(uniciEvalConfigSchema, {}),
  fallback: v.optional(uniciFallbackConfigSchema, {}),
});

export type UniciEvalConfig = v.InferOutput<typeof uniciEvalConfigSchema>;
export type UniciFallbackConfig = v.InferOutput<typeof uniciFallbackConfigSchema>;
export type UniciConfig = v.InferOutput<typeof uniciConfigSchema>;

export class UniciConfigError extends Error {
  readonly line: number | undefined;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `Invalid .unici.toml at line ${line}: ${message}`);
    this.name = "UniciConfigError";
    this.line = line;
  }
}

interface ParsedTomlString {
  value: string;
  nextIndex: number;
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

function isBareKeyChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    char === "_" ||
    char === "-"
  );
}

function skipWhitespaceAndComments(
  source: string,
  start: number,
  lineRef: { line: number },
): number {
  let index = start;
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === "\n") {
      lineRef.line += 1;
      index += 1;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      index += 1;
      continue;
    }
    if (char === "#") {
      while (index < source.length && source[index] !== "\n") {
        index += 1;
      }
      continue;
    }
    break;
  }
  return index;
}

function skipHorizontalSpace(source: string, start: number): number {
  let index = start;
  while (index < source.length && (source[index] === " " || source[index] === "\t")) {
    index += 1;
  }
  return index;
}

function parseBasicString(source: string, start: number, line: number): ParsedTomlString {
  let index = start + 1;
  let value = "";
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === '"') {
      return { value, nextIndex: index + 1 };
    }
    if (char === "\n" || char === "\r") {
      throw new UniciConfigError("unterminated string literal", line);
    }
    if (char === "\\") {
      const escaped = source[index + 1];
      if (escaped === undefined) {
        throw new UniciConfigError("unterminated escape sequence", line);
      }
      switch (escaped) {
        case '"':
          value += '"';
          break;
        case "\\":
          value += "\\";
          break;
        case "n":
          value += "\n";
          break;
        case "r":
          value += "\r";
          break;
        case "t":
          value += "\t";
          break;
        case "b":
          value += "\b";
          break;
        case "f":
          value += "\f";
          break;
        default:
          throw new UniciConfigError(`unsupported escape sequence \\${escaped}`, line);
      }
      index += 2;
      continue;
    }
    value += char;
    index += 1;
  }
  throw new UniciConfigError("unterminated string literal", line);
}

function parseLiteralString(source: string, start: number, line: number): ParsedTomlString {
  let index = start + 1;
  let value = "";
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === "'") {
      return { value, nextIndex: index + 1 };
    }
    if (char === "\n" || char === "\r") {
      throw new UniciConfigError("unterminated literal string", line);
    }
    value += char;
    index += 1;
  }
  throw new UniciConfigError("unterminated literal string", line);
}

function parseKey(source: string, start: number, line: number): ParsedTomlString {
  const first = source[start] ?? "";
  if (first === '"') {
    return parseBasicString(source, start, line);
  }
  if (first === "'") {
    return parseLiteralString(source, start, line);
  }
  let index = start;
  while (index < source.length && isBareKeyChar(source[index] ?? "")) {
    index += 1;
  }
  if (index === start) {
    throw new UniciConfigError("expected key name", line);
  }
  return { value: source.slice(start, index), nextIndex: index };
}

function parseValue(
  source: string,
  start: number,
  lineRef: { line: number },
): { value: unknown; nextIndex: number } {
  const index = skipWhitespaceAndComments(source, start, lineRef);
  const char = source[index];
  if (char === undefined) {
    throw new UniciConfigError("expected value", lineRef.line);
  }
  if (char === '"') {
    const parsed = parseBasicString(source, index, lineRef.line);
    return { value: parsed.value, nextIndex: parsed.nextIndex };
  }
  if (char === "'") {
    const parsed = parseLiteralString(source, index, lineRef.line);
    return { value: parsed.value, nextIndex: parsed.nextIndex };
  }
  if (char === "[") {
    return parseArray(source, index, lineRef);
  }
  let end = index;
  while (end < source.length) {
    const current = source[end] ?? "";
    if (isWhitespace(current) || current === "," || current === "]" || current === "#") {
      break;
    }
    end += 1;
  }
  const token = source.slice(index, end);
  if (token === "true") {
    return { value: true, nextIndex: end };
  }
  if (token === "false") {
    return { value: false, nextIndex: end };
  }
  throw new UniciConfigError(`unsupported value "${token}"`, lineRef.line);
}

function parseArray(
  source: string,
  start: number,
  lineRef: { line: number },
): { value: unknown[]; nextIndex: number } {
  const items: unknown[] = [];
  let index = start + 1;
  while (index < source.length) {
    index = skipWhitespaceAndComments(source, index, lineRef);
    if (source[index] === "]") {
      return { value: items, nextIndex: index + 1 };
    }
    const element = parseValue(source, index, lineRef);
    items.push(element.value);
    index = skipWhitespaceAndComments(source, element.nextIndex, lineRef);
    const next = source[index];
    if (next === ",") {
      index += 1;
      continue;
    }
    if (next === "]") {
      return { value: items, nextIndex: index + 1 };
    }
    throw new UniciConfigError("expected ',' or ']' in array", lineRef.line);
  }
  throw new UniciConfigError("unterminated array", lineRef.line);
}

function consumeLineEnd(source: string, start: number, lineRef: { line: number }): number {
  let index = skipHorizontalSpace(source, start);
  if (index >= source.length) {
    return index;
  }
  const char = source[index];
  if (char === "#") {
    while (index < source.length && source[index] !== "\n") {
      index += 1;
    }
  }
  if (source[index] === "\r") {
    index += 1;
  }
  if (source[index] === "\n") {
    lineRef.line += 1;
    return index + 1;
  }
  if (index >= source.length) {
    return index;
  }
  throw new UniciConfigError("unexpected trailing content", lineRef.line);
}

export function parseUniciToml(source: string): UniciConfig {
  const root: Record<string, Record<string, unknown>> = {};
  const seenTables = new Set<string>();
  let currentTableName: string | null = null;
  const lineRef = { line: 1 };
  let index = 0;

  while (index < source.length) {
    index = skipWhitespaceAndComments(source, index, lineRef);
    if (index >= source.length) {
      break;
    }
    if (source[index] === "[") {
      const headerStart = skipHorizontalSpace(source, index + 1);
      const header = parseKey(source, headerStart, lineRef.line);
      const closeIndex = skipHorizontalSpace(source, header.nextIndex);
      if (source[closeIndex] !== "]") {
        throw new UniciConfigError("expected ']' after table name", lineRef.line);
      }
      if (seenTables.has(header.value)) {
        throw new UniciConfigError(`duplicate table [${header.value}]`, lineRef.line);
      }
      seenTables.add(header.value);
      root[header.value] = {};
      currentTableName = header.value;
      index = consumeLineEnd(source, closeIndex + 1, lineRef);
      continue;
    }
    if (currentTableName === null) {
      throw new UniciConfigError("keys must appear under a [table] header", lineRef.line);
    }
    const key = parseKey(source, index, lineRef.line);
    const equalsIndex = skipHorizontalSpace(source, key.nextIndex);
    if (source[equalsIndex] !== "=") {
      throw new UniciConfigError(`expected '=' after key "${key.value}"`, lineRef.line);
    }
    const table = root[currentTableName] ?? {};
    if (Object.hasOwn(table, key.value)) {
      throw new UniciConfigError(
        `duplicate key "${key.value}" in [${currentTableName}]`,
        lineRef.line,
      );
    }
    const valueResult = parseValue(source, equalsIndex + 1, lineRef);
    table[key.value] = valueResult.value;
    root[currentTableName] = table;
    index = consumeLineEnd(source, valueResult.nextIndex, lineRef);
  }

  const parsed = v.safeParse(uniciConfigSchema, root);
  if (!parsed.success) {
    const firstIssue = parsed.issues[0];
    throw new UniciConfigError(firstIssue?.message ?? "schema validation failed");
  }
  return parsed.output;
}
