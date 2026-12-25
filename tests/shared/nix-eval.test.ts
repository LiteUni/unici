import { describe, expect, it } from "vitest";
import { parseNixEvalJobsOutput } from "../../src/shared/nix-eval.ts";

describe("parseNixEvalJobsOutput", () => {
  it("parses nix-eval-jobs JSONL output including cache status and constituents", () => {
    const raw = [
      JSON.stringify({
        attr: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-hello.drv",
        name: "hello-1.0",
        outputs: { out: "/nix/store/bbb-hello", dev: "/nix/store/ccc-hello-dev" },
        cacheStatus: "cached",
        constituents: ["/nix/store/000-dep.drv"],
      }),
      JSON.stringify({
        attrPath: ["checks", "aarch64-darwin", "smoke"],
        system: "aarch64-darwin",
        drvPath: "/nix/store/ddd-smoke.drv",
        name: "smoke",
        outputs: { out: "/nix/store/eee-smoke" },
        isCached: false,
      }),
      JSON.stringify({
        attr: "packages.x86_64-linux.broken",
        error: "attribute 'missing' missing",
      }),
    ].join("\n");

    const parsed = parseNixEvalJobsOutput(raw);
    expect(parsed.builds).toEqual([
      {
        attrPath: "packages.x86_64-linux.hello",
        system: "x86_64-linux",
        drvPath: "/nix/store/aaa-hello.drv",
        nixName: "hello-1.0",
        isCached: true,
        priority: 100,
        dependsOnDrvPaths: ["/nix/store/000-dep.drv"],
        outputs: [
          { name: "out", outPath: "/nix/store/bbb-hello" },
          { name: "dev", outPath: "/nix/store/ccc-hello-dev" },
        ],
      },
      {
        attrPath: "checks.aarch64-darwin.smoke",
        system: "aarch64-darwin",
        drvPath: "/nix/store/ddd-smoke.drv",
        nixName: "smoke",
        isCached: false,
        priority: 100,
        dependsOnDrvPaths: [],
        outputs: [{ name: "out", outPath: "/nix/store/eee-smoke" }],
      },
    ]);
    expect(parsed.errors).toEqual([
      { attrPath: "packages.x86_64-linux.broken", error: "attribute 'missing' missing" },
    ]);
  });

  it("parses pre-evaluated ingest build plan JSON arrays", () => {
    const raw = JSON.stringify([
      {
        attrPath: "packages.x86_64-linux.app",
        system: "x86_64-linux",
        drvPath: "/nix/store/app.drv",
        nixName: "app-2.0",
        isCached: false,
        outputs: [{ name: "out", outPath: "/nix/store/app" }],
      },
    ]);

    const parsed = parseNixEvalJobsOutput(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.builds).toHaveLength(1);
    expect(parsed.builds[0]?.nixName).toBe("app-2.0");
    expect(parsed.builds[0]?.dependsOnDrvPaths).toEqual([]);
  });
});
