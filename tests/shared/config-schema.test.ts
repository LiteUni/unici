import { describe, expect, it } from "vitest";
import { parseUniciToml, UniciConfigError } from "../../packages/shared/src/config/schema.ts";

describe("parseUniciToml", () => {
  it("parses eval and fallback tables with comments and multiline arrays", () => {
    const config = parseUniciToml(`
      # Repository CI configuration
      [eval]
      attr_roots = [
        "packages", # default packages
        'checks',
      ]

      [fallback]
      enabled = true
      exclude_workflows = ["release.yml"]
      triggers = ["pull_request", "push"]
      systems = ["x86_64-linux", "aarch64-darwin"]
      command = "  npm test  "
    `);

    expect(config).toEqual({
      eval: { attr_roots: ["packages", "checks"] },
      fallback: {
        enabled: true,
        exclude_workflows: ["release.yml"],
        triggers: ["pull_request", "push"],
        systems: ["x86_64-linux", "aarch64-darwin"],
        command: "npm test",
      },
    });
  });

  it("fills defaults for omitted sections", () => {
    expect(parseUniciToml("")).toEqual({
      eval: { attr_roots: ["hydraJobs", "checks", "packages"] },
      fallback: {
        enabled: false,
        exclude_workflows: [],
        triggers: [],
        systems: [],
      },
    });
  });

  it("rejects unknown keys, duplicate tables, empty fallback command, and top-level keys", () => {
    expect(() => parseUniciToml('[fallback]\ncommand = "   "')).toThrow(UniciConfigError);
    expect(() => parseUniciToml('[eval]\nunknown = "x"')).toThrow(UniciConfigError);
    expect(() => parseUniciToml("[eval]\n[eval]")).toThrow(UniciConfigError);
    expect(() => parseUniciToml("enabled = true")).toThrow(UniciConfigError);
    expect(() => parseUniciToml("[unknown]\nfoo = true")).toThrow(UniciConfigError);
  });
});
