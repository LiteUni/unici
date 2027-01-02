import type { UiLogChunk } from "../../packages/shared/src/index.ts";
import { describe, expect, it } from "vitest";
import {
  appendLogChunks,
  createLogBuffer,
  filterLogLines,
  formatStreamCounts,
  getDisplayLogLines,
  isNonTerminalBuildStatus,
  isTerminalBuildStatus,
  safeLogDownloadUrl,
  shouldAutoScroll,
} from "../../packages/web/src/features/builds/helpers.ts";

function makeChunk(id: number, text: string, stream: UiLogChunk["stream"] = "stdout"): UiLogChunk {
  return {
    id,
    attemptId: "att-1",
    stream,
    text,
    byteLength: text.length,
    createdAt: id * 1000,
  };
}

describe("builds log helpers", () => {
  it("deduplicates overlapping chunks and joins partial lines per stream", () => {
    let buffer = createLogBuffer([makeChunk(1, "hello "), makeChunk(2, "world\nline2\r\n")]);
    buffer = appendLogChunks(buffer, [
      makeChunk(2, "duplicate-should-be-ignored\n"),
      makeChunk(4, "err-line\n", "stderr"),
      makeChunk(3, "partial-before-stderr"),
    ]);

    const lines = getDisplayLogLines(buffer);
    expect(lines.map((line) => [line.lineNumber, line.stream, line.text])).toEqual([
      [1, "stdout", "hello world"],
      [2, "stdout", "line2"],
      [3, "stdout", "partial-before-stderr"],
      [4, "stderr", "err-line"],
    ]);
    expect(buffer.lastChunkId).toBe(4);
  });

  it("bounds retained lines by maxLines and maxBytes while preserving line numbers", () => {
    const chunks = [makeChunk(1, "first-line\nsecond-line\nthird-line\nfourth-line\nfifth-line\n")];
    const lineCapped = createLogBuffer(chunks, { maxLines: 3, maxBytes: 1024 });
    expect(lineCapped.trimmed).toBe(true);
    expect(lineCapped.droppedLines).toBe(2);
    expect(lineCapped.lines.map((line) => line.lineNumber)).toEqual([3, 4, 5]);

    const byteCapped = createLogBuffer(chunks, { maxLines: 100, maxBytes: 25 });
    expect(byteCapped.trimmed).toBe(true);
    expect(byteCapped.totalBytes).toBeLessThanOrEqual(25);
    expect(byteCapped.droppedLines).toBeGreaterThan(0);

    const unterminated = createLogBuffer([makeChunk(1, "abcdefghij"), makeChunk(2, "klmnopqrst")], {
      maxLines: 3,
      maxBytes: 12,
    });
    expect(unterminated.trimmed).toBe(true);
    const retainedBytes =
      unterminated.lines.reduce((sum, line) => sum + line.byteLength, 0) +
      (unterminated.pendingTail?.byteLength ?? 0);
    expect(retainedBytes).toBeLessThanOrEqual(24);
    expect(unterminated.pendingTail?.byteLength ?? 0).toBeLessThanOrEqual(12);
    expect(unterminated.lines.length).toBeLessThanOrEqual(3);

    const manyLines = Array.from({ length: 200 }, (_, i) => `row-${i + 1}\n`).join("");
    const skipped = createLogBuffer([makeChunk(1, manyLines)], { maxLines: 5, maxBytes: 1024 });
    expect(skipped.trimmed).toBe(true);
    expect(skipped.droppedLines).toBe(195);
    expect(skipped.lines.map((line) => line.lineNumber)).toEqual([196, 197, 198, 199, 200]);
  });

  it("filters log lines by substring query and stream and counts streams", () => {
    const buffer = createLogBuffer([
      makeChunk(1, "Building drv\nWarning: slow\n", "stdout"),
      makeChunk(2, "error: missing dep\n", "stderr"),
      makeChunk(3, "attempt started\n", "system"),
    ]);
    const lines = getDisplayLogLines(buffer);
    expect(formatStreamCounts(lines)).toEqual({
      all: 4,
      stdout: 2,
      stderr: 1,
      system: 1,
    });
    expect(filterLogLines(lines, "MISSING", "stderr").map((line) => line.text)).toEqual([
      "error: missing dep",
    ]);
    expect(filterLogLines(lines, "warning", "stderr")).toHaveLength(0);
  });

  it("detects terminal states, auto-scroll threshold, and safe raw log URLs", () => {
    expect(isNonTerminalBuildStatus("running")).toBe(true);
    expect(isNonTerminalBuildStatus("queued")).toBe(true);
    expect(isNonTerminalBuildStatus("blocked")).toBe(true);
    expect(isTerminalBuildStatus("succeeded")).toBe(true);
    expect(isTerminalBuildStatus("failed_build")).toBe(true);

    expect(shouldAutoScroll(1000, 700, 280)).toBe(true);
    expect(shouldAutoScroll(1000, 600, 280)).toBe(false);

    expect(safeLogDownloadUrl("/build/123/log/raw")).toBe("/build/123/log/raw");
    expect(safeLogDownloadUrl("//evil.example/log")).toBeNull();
    expect(safeLogDownloadUrl("javascript:alert(1)")).toBeNull();
    expect(safeLogDownloadUrl("https://ci.example/build/123/log/raw")).toBe(
      "https://ci.example/build/123/log/raw",
    );
  });
});
