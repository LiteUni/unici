import * as v from "valibot";
import type { FailureKind } from "../domain/models.ts";

const nixPrefix = "@nix ";

const nixFieldSchema = v.union([v.string(), v.number(), v.boolean(), v.null()]);

export const nixStartEventSchema = v.object({
  action: v.literal("start"),
  id: v.number(),
  level: v.optional(v.number()),
  parent: v.optional(v.number()),
  text: v.optional(v.string()),
  type: v.number(),
  fields: v.optional(v.array(nixFieldSchema), []),
});

export const nixStopEventSchema = v.object({
  action: v.literal("stop"),
  id: v.number(),
});

export const nixResultEventSchema = v.object({
  action: v.literal("result"),
  id: v.number(),
  type: v.number(),
  fields: v.optional(v.array(nixFieldSchema), []),
});

export const nixMsgEventSchema = v.object({
  action: v.literal("msg"),
  level: v.number(),
  msg: v.string(),
});

export const nixInternalEventSchema = v.variant("action", [
  nixStartEventSchema,
  nixStopEventSchema,
  nixResultEventSchema,
  nixMsgEventSchema,
]);

export type NixInternalEvent = v.InferOutput<typeof nixInternalEventSchema>;

export type ParsedNixLogLine =
  | { kind: "event"; event: NixInternalEvent }
  | { kind: "text"; text: string }
  | { kind: "invalid"; raw: string; error: string };

const resultTypeBuildLogLine = 101;
const resultTypeSetPhase = 105;
const resultTypePostBuildLogLine = 108;

export function parseNixLogLine(line: string): ParsedNixLogLine {
  if (!line.startsWith(nixPrefix)) {
    return { kind: "text", text: line };
  }
  const payload = line.slice(nixPrefix.length).trim();
  let decoded: unknown;
  try {
    decoded = JSON.parse(payload);
  } catch (error) {
    return {
      kind: "invalid",
      raw: line,
      error: error instanceof Error ? error.message : "invalid JSON",
    };
  }
  const parsed = v.safeParse(nixInternalEventSchema, decoded);
  if (!parsed.success) {
    return {
      kind: "invalid",
      raw: line,
      error: parsed.issues[0]?.message ?? "invalid @nix event shape",
    };
  }
  return { kind: "event", event: parsed.output };
}

export function renderNixLogEvent(event: NixInternalEvent): string {
  switch (event.action) {
    case "msg":
      return event.msg;
    case "start":
      if (event.text && event.text.length > 0) {
        return event.text;
      }
      return "";
    case "stop":
      return "";
    case "result": {
      if (event.type === resultTypeBuildLogLine || event.type === resultTypePostBuildLogLine) {
        return typeof event.fields[0] === "string" ? event.fields[0] : "";
      }
      if (event.type === resultTypeSetPhase && typeof event.fields[0] === "string") {
        return `phase: ${event.fields[0]}`;
      }
      return "";
    }
  }
}

export function renderNixLogLine(line: string): string {
  const parsed = parseNixLogLine(line);
  if (parsed.kind === "text") {
    return parsed.text;
  }
  if (parsed.kind === "invalid") {
    return parsed.raw;
  }
  return renderNixLogEvent(parsed.event);
}

const oomPatterns: readonly string[] = [
  "failed due to signal 9",
  "killed by signal 9",
  "oom-killer",
  "out of memory",
  "cannot allocate memory",
];

const enospcPatterns: readonly string[] = [
  "no space left on device",
  "enospc",
  "disk quota exceeded",
];

const substituterPatterns: readonly string[] = [
  "substituter",
  "subster",
  "binary cache",
  "unable to download",
  "error: cannot download",
  "ssl connect error",
  "connection reset by peer",
  "narinfo",
  "could not resolve host",
  "timed out waiting for response",
];

const drvFailedPatterns: readonly string[] = ["failed with exit code", "build failed"];

export function classifyNixFailure(logText: string, exitCode?: number | null): FailureKind | null {
  const normalized = logText.toLowerCase();
  for (const pattern of oomPatterns) {
    if (normalized.includes(pattern)) {
      return "oom";
    }
  }
  for (const pattern of enospcPatterns) {
    if (normalized.includes(pattern)) {
      return "enospc";
    }
  }
  for (const pattern of substituterPatterns) {
    if (normalized.includes(pattern)) {
      return "substituter_error";
    }
  }
  for (const pattern of drvFailedPatterns) {
    if (normalized.includes(pattern)) {
      return "drv_failed";
    }
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    return "drv_failed";
  }
  return null;
}
