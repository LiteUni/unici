import { describe, expect, it } from "vitest";
import {
  classifyNixFailure,
  parseNixLogLine,
  renderNixLogLine,
} from "../../packages/shared/src/nix/log.ts";

describe("nix-log", () => {
  it("parses and renders @nix internal-json events", () => {
    const startLine = '@nix {"action":"start","id":1,"type":105,"text":"building widget"}';
    expect(parseNixLogLine(startLine)).toEqual({
      kind: "event",
      event: { action: "start", id: 1, type: 105, text: "building widget", fields: [] },
    });
    expect(renderNixLogLine(startLine)).toBe("building widget");

    const buildLogLine = '@nix {"action":"result","id":1,"type":101,"fields":["compiling main.c"]}';
    expect(renderNixLogLine(buildLogLine)).toBe("compiling main.c");

    const setPhaseLine = '@nix {"action":"result","id":1,"type":105,"fields":["buildPhase"]}';
    expect(renderNixLogLine(setPhaseLine)).toBe("phase: buildPhase");

    const msgLine = '@nix {"action":"msg","level":0,"msg":"error: build failed"}';
    expect(renderNixLogLine(msgLine)).toBe("error: build failed");

    const stopLine = '@nix {"action":"stop","id":1}';
    expect(renderNixLogLine(stopLine)).toBe("");
  });

  it("handles plain text and malformed @nix lines", () => {
    expect(parseNixLogLine("plain log line")).toEqual({ kind: "text", text: "plain log line" });
    expect(renderNixLogLine("plain log line")).toBe("plain log line");

    const malformed = parseNixLogLine("@nix {not-json");
    expect(malformed.kind).toBe("invalid");
    expect(renderNixLogLine("@nix {not-json")).toBe("@nix {not-json");
  });

  it("classifies deterministic nix failure kinds", () => {
    expect(classifyNixFailure("builder for '/nix/store/x.drv' failed due to signal 9")).toBe("oom");
    expect(classifyNixFailure("error: No space left on device")).toBe("enospc");
    expect(classifyNixFailure("warning: error from subster https://cache.example.com")).toBe(
      "substituter_error",
    );
    expect(classifyNixFailure("unable to download 'https://cache.example.com/a.narinfo'")).toBe(
      "substituter_error",
    );
    expect(classifyNixFailure("builder for '/nix/store/x.drv' failed with exit code 1")).toBe(
      "drv_failed",
    );
    expect(classifyNixFailure("unknown error", 2)).toBe("drv_failed");
    expect(classifyNixFailure("build succeeded", 0)).toBeNull();
  });
});
