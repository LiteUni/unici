import type { BuildStatus, LogStream, UiLogChunk } from "@unici/shared";
import { terminalBuildStatuses } from "@unici/shared";

export type LogStreamFilter = "all" | LogStream;

export interface LogLine {
  key: string;
  lineNumber: number;
  chunkId: number;
  stream: LogStream;
  text: string;
  byteLength: number;
}

export interface LogBufferLimits {
  maxLines: number;
  maxBytes: number;
}

export interface LogBuffer {
  lines: LogLine[];
  totalBytes: number;
  lastChunkId: number;
  nextLineNumber: number;
  droppedLines: number;
  trimmed: boolean;
  pendingTail: {
    stream: LogStream;
    chunkId: number;
    text: string;
    byteLength: number;
  } | null;
}

export const defaultLogBufferLimits: LogBufferLimits = {
  maxLines: 5000,
  maxBytes: 2 * 1024 * 1024,
};

const maxSingleLineBytesCap = 64 * 1024;
const terminalStatusSet = new Set<BuildStatus>(terminalBuildStatuses);
const textEncoder = new TextEncoder();

export function isTerminalBuildStatus(status: BuildStatus): boolean {
  return terminalStatusSet.has(status);
}

export function isNonTerminalBuildStatus(status: BuildStatus): boolean {
  return !terminalStatusSet.has(status);
}

function measureUtf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function emptyLogBuffer(): LogBuffer {
  return {
    lines: [],
    totalBytes: 0,
    lastChunkId: 0,
    nextLineNumber: 1,
    droppedLines: 0,
    trimmed: false,
    pendingTail: null,
  };
}

function splitUtf8PrefixByBytes(text: string, maxBytes: number): [string, string] {
  const safeMax = Math.max(4, maxBytes);
  let bytes = 0;
  let splitIndex = 0;
  while (splitIndex < text.length) {
    const codePoint = text.codePointAt(splitIndex)!;
    const charUnits = codePoint > 0xffff ? 2 : 1;
    const charBytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > safeMax) {
      break;
    }
    bytes += charBytes;
    splitIndex += charUnits;
  }
  if (splitIndex === 0) {
    const codePoint = text.codePointAt(0)!;
    splitIndex = codePoint > 0xffff ? 2 : 1;
  }
  return [text.slice(0, splitIndex), text.slice(splitIndex)];
}

function appendBoundedLine(
  state: {
    lines: LogLine[];
    startIndex: number;
    totalBytes: number;
    nextLineNumber: number;
    droppedLines: number;
    trimmed: boolean;
  },
  chunkId: number,
  stream: LogStream,
  rawText: string,
  limits: LogBufferLimits,
  knownByteLength?: number,
): void {
  const lineBytes = (knownByteLength ?? measureUtf8Bytes(rawText)) + 1;
  state.lines.push({
    key: `${chunkId}-${state.nextLineNumber}`,
    lineNumber: state.nextLineNumber,
    chunkId,
    stream,
    text: rawText,
    byteLength: lineBytes,
  });
  state.nextLineNumber += 1;
  state.totalBytes += lineBytes;

  while (
    state.startIndex < state.lines.length &&
    (state.lines.length - state.startIndex > limits.maxLines || state.totalBytes > limits.maxBytes)
  ) {
    const dropped = state.lines[state.startIndex]!;
    state.totalBytes -= dropped.byteLength;
    state.droppedLines += 1;
    state.trimmed = true;
    state.startIndex += 1;
  }

  // Periodically compact dead prefix slots so peak array size stays bounded during huge ingestions
  if (state.startIndex >= 512 && state.startIndex * 2 >= state.lines.length) {
    state.lines.splice(0, state.startIndex);
    state.startIndex = 0;
  }
}

function normalizeChunkText(text: string): string {
  if (!text.includes("\r")) {
    return text;
  }
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function countNewlinesAndTailStart(
  text: string,
  maxLines: number,
): { skipLines: number; startOffset: number } {
  if (maxLines <= 0) {
    return { skipLines: 0, startOffset: 0 };
  }
  let newlineCount = 0;
  let pos = text.length;
  // Walk backwards from the end so oversized chunks only allocate line objects for the retained window
  while (pos > 0) {
    const prev = text.lastIndexOf("\n", pos - 1);
    if (prev === -1) {
      break;
    }
    newlineCount += 1;
    if (newlineCount > maxLines) {
      let skipped = 0;
      let scan = 0;
      while (scan <= prev) {
        const nextNl = text.indexOf("\n", scan);
        if (nextNl === -1 || nextNl > prev) {
          break;
        }
        skipped += 1;
        scan = nextNl + 1;
      }
      return { skipLines: skipped, startOffset: prev + 1 };
    }
    pos = prev;
  }
  return { skipLines: 0, startOffset: 0 };
}

function emitTextSegments(
  state: {
    lines: LogLine[];
    startIndex: number;
    totalBytes: number;
    nextLineNumber: number;
    droppedLines: number;
    trimmed: boolean;
  },
  chunkId: number,
  stream: LogStream,
  text: string,
  limits: LogBufferLimits,
  maxLineBytes: number,
): void {
  let remaining = text;
  while (measureUtf8Bytes(remaining) > maxLineBytes) {
    const [head, tail] = splitUtf8PrefixByBytes(remaining, maxLineBytes);
    appendBoundedLine(state, chunkId, stream, head, limits);
    remaining = tail;
  }
  appendBoundedLine(state, chunkId, stream, remaining, limits);
}

export function appendLogChunks(
  existing: LogBuffer,
  incoming: readonly UiLogChunk[],
  limits: LogBufferLimits = defaultLogBufferLimits,
): LogBuffer {
  if (incoming.length === 0) {
    return existing;
  }

  const maxLineBytes = Math.max(4, Math.min(limits.maxBytes, maxSingleLineBytesCap));
  const ordered = [...incoming].toSorted((left, right) => left.id - right.id);
  let lastChunkId = existing.lastChunkId;
  let pendingTail = existing.pendingTail;
  let mutated = false;

  const state = {
    lines: [...existing.lines],
    startIndex: 0,
    totalBytes: existing.totalBytes,
    nextLineNumber: existing.nextLineNumber,
    droppedLines: existing.droppedLines,
    trimmed: existing.trimmed,
  };

  for (const chunk of ordered) {
    if (chunk.id <= lastChunkId) {
      continue;
    }
    lastChunkId = chunk.id;
    mutated = true;

    const normalized = normalizeChunkText(chunk.text);
    if (normalized.length === 0) {
      continue;
    }

    if (pendingTail && pendingTail.stream !== chunk.stream) {
      appendBoundedLine(
        state,
        pendingTail.chunkId,
        pendingTail.stream,
        pendingTail.text,
        limits,
        pendingTail.byteLength,
      );
      pendingTail = null;
    }

    const firstNewline = normalized.indexOf("\n");
    if (firstNewline === -1) {
      const combined = pendingTail ? pendingTail.text + normalized : normalized;
      let remainder = combined;
      while (measureUtf8Bytes(remainder) > maxLineBytes) {
        const [head, tail] = splitUtf8PrefixByBytes(remainder, maxLineBytes);
        appendBoundedLine(state, chunk.id, chunk.stream, head, limits);
        remainder = tail;
      }
      if (remainder.length > 0) {
        pendingTail = {
          stream: chunk.stream,
          chunkId: chunk.id,
          text: remainder,
          byteLength: measureUtf8Bytes(remainder),
        };
      } else {
        pendingTail = null;
      }
      continue;
    }

    // Complete the carried-over line before scanning the rest of this chunk
    let cursor = 0;
    if (pendingTail) {
      const completed = pendingTail.text + normalized.slice(0, firstNewline);
      pendingTail = null;
      emitTextSegments(state, chunk.id, chunk.stream, completed, limits, maxLineBytes);
      cursor = firstNewline + 1;
    }

    const body = cursor > 0 ? normalized.slice(cursor) : normalized;
    if (body.length === 0) {
      continue;
    }

    const { skipLines, startOffset } = countNewlinesAndTailStart(body, limits.maxLines);
    if (skipLines > 0) {
      state.nextLineNumber += skipLines;
      state.droppedLines += state.lines.length - state.startIndex + skipLines;
      state.lines.length = 0;
      state.startIndex = 0;
      state.totalBytes = 0;
      state.trimmed = true;
    }

    let scan = startOffset;
    while (scan < body.length) {
      const nextNl = body.indexOf("\n", scan);
      if (nextNl === -1) {
        break;
      }
      const lineText = body.slice(scan, nextNl);
      emitTextSegments(state, chunk.id, chunk.stream, lineText, limits, maxLineBytes);
      scan = nextNl + 1;
    }

    if (scan < body.length) {
      let remainder = body.slice(scan);
      while (measureUtf8Bytes(remainder) > maxLineBytes) {
        const [head, tail] = splitUtf8PrefixByBytes(remainder, maxLineBytes);
        appendBoundedLine(state, chunk.id, chunk.stream, head, limits);
        remainder = tail;
      }
      if (remainder.length > 0) {
        pendingTail = {
          stream: chunk.stream,
          chunkId: chunk.id,
          text: remainder,
          byteLength: measureUtf8Bytes(remainder),
        };
      }
    }
  }

  if (!mutated) {
    return existing;
  }

  const finalLines = state.startIndex > 0 ? state.lines.slice(state.startIndex) : state.lines;
  return {
    lines: finalLines,
    totalBytes: Math.max(0, state.totalBytes),
    lastChunkId,
    nextLineNumber: state.nextLineNumber,
    droppedLines: state.droppedLines,
    trimmed: state.trimmed,
    pendingTail,
  };
}

export function createLogBuffer(
  chunks: readonly UiLogChunk[] = [],
  limits: LogBufferLimits = defaultLogBufferLimits,
): LogBuffer {
  return appendLogChunks(emptyLogBuffer(), chunks, limits);
}

export function getDisplayLogLines(buffer: LogBuffer): LogLine[] {
  if (!buffer.pendingTail) {
    return buffer.lines;
  }
  return [
    ...buffer.lines,
    {
      key: `${buffer.pendingTail.chunkId}-${buffer.nextLineNumber}-tail`,
      lineNumber: buffer.nextLineNumber,
      chunkId: buffer.pendingTail.chunkId,
      stream: buffer.pendingTail.stream,
      text: buffer.pendingTail.text,
      byteLength: buffer.pendingTail.byteLength,
    },
  ];
}

export function filterLogLines(
  lines: readonly LogLine[],
  query: string,
  streamFilter: LogStreamFilter,
): LogLine[] {
  const lowered = query.trim().toLowerCase();
  if (lowered.length === 0 && streamFilter === "all") {
    return [...lines];
  }
  return lines.filter((line) => {
    if (streamFilter !== "all" && line.stream !== streamFilter) {
      return false;
    }
    if (lowered.length > 0 && !line.text.toLowerCase().includes(lowered)) {
      return false;
    }
    return true;
  });
}

export function formatStreamCounts(lines: readonly LogLine[]): {
  all: number;
  stdout: number;
  stderr: number;
  system: number;
} {
  let stdout = 0;
  let stderr = 0;
  let system = 0;
  for (const line of lines) {
    if (line.stream === "stderr") {
      stderr += 1;
    } else if (line.stream === "system") {
      system += 1;
    } else {
      stdout += 1;
    }
  }
  return {
    all: lines.length,
    stdout,
    stderr,
    system,
  };
}

export function shouldAutoScroll(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  thresholdPx = 36,
): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= thresholdPx;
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

export function safeLogDownloadUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasUnsafeControlOrBackslash(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("/")) {
    return trimmed.startsWith("//") ? null : trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}
